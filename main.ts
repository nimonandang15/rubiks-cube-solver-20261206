// Kociemba two-phase Rubik's Cube solver, written from scratch in this session.
// Single file, plain JavaScript (Node 22 runs it as main.ts), no dependencies,
// no clock, no randomness: every search is cut off by a fixed node budget, so
// two runs on the same set write byte-identical output.
//
// Method:
//  * The cube is modelled on facelets first: each facelet has a 3D position and
//    an outward normal, from the net layout (U up, F at the bottom of U's
//    picture, F at the top of D's). A face turn rotates the facelets of that
//    layer by 90 degrees about the face axis. That gives a facelet permutation
//    per face, from geometry alone.
//  * Cubie coordinates (corner twist / edge flip / slice positions / corner and
//    edge permutations) are read off the facelets with fixed slot tables from
//    the same geometry. The 18 move deltas in cubie form come from applying
//    each facelet permutation to the solved cube and reading the coordinates
//    back, so the cubie model and the facelet model agree by construction.
//  * Move tables and four pruning tables (slice x twist, slice x flip,
//    corner-perm x slice-perm, edge-perm x slice-perm) are built at startup by
//    breadth-first search from the solved state. No tables are shipped.
//  * Search: for total length L = 16, 17, ... 24, one depth-first phase-1
//    search over twist/flip/slice coordinates only (no cubie arrays per node);
//    whenever a node lies in the phase-2 subgroup, a depth-first phase-2
//    search over corner/edge/slice-perm coordinates tries to finish within
//    the remaining moves. Each phase-2 call has its own small node cap, so one
//    hard subgroup state cannot eat the whole pass. The first L that yields a
//    verified solution wins. The whole search runs in three orientations
//    (phase-2 axis U/D, R/L, F/B — the same cube with a different face called
//    U) and keeps the shortest solution, since a cube's hardness varies a
//    lot by axis.
//
// Interface (per the competition rules): reads /input/<id>/cube.txt for every
// id in /input (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override), writes
// /output/<id>/solution.txt with moves separated by spaces.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- geometry
const FACES = 'URFDLB';
const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of U, R, F, D, L, B

// Facelet positions and normals, from the net layout, with x right, y up,
// z towards the viewer (F):
//   U(r,c) = (c-1, 1, r-1)   D(r,c) = (c-1, -1, 1-r)
//   F(r,c) = (c-1, 1-r, 1)   B(r,c) = (1-c, 1-r, -1)
//   R(r,c) = (1, 1-r, 1-c)   L(r,c) = (-1, 1-r, c-1)
const POS = new Int8Array(54 * 3);
const NORM = new Int8Array(54 * 3);
for (let f = 0; f < 6; f++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const i = f * 9 + r * 3 + c;
      let p;
      let n;
      if (f === 0) { p = [c - 1, 1, r - 1]; n = [0, 1, 0]; }
      else if (f === 3) { p = [c - 1, -1, 1 - r]; n = [0, -1, 0]; }
      else if (f === 2) { p = [c - 1, 1 - r, 1]; n = [0, 0, 1]; }
      else if (f === 5) { p = [1 - c, 1 - r, -1]; n = [0, 0, -1]; }
      else if (f === 1) { p = [1, 1 - r, 1 - c]; n = [1, 0, 0]; }
      else { p = [-1, 1 - r, c - 1]; n = [-1, 0, 0]; }
      POS[i * 3] = p[0]; POS[i * 3 + 1] = p[1]; POS[i * 3 + 2] = p[2];
      NORM[i * 3] = n[0]; NORM[i * 3 + 1] = n[1]; NORM[i * 3 + 2] = n[2];
    }
  }
}

// Rotate a vector by 90 degrees about an axis, right-hand rule for dir = 1.
function rot90v(x, y, z, axis, dir) {
  if (axis === 0) return dir === 1 ? [x, -z, y] : [x, z, -y];
  if (axis === 1) return dir === 1 ? [z, y, -x] : [-z, y, x];
  return dir === 1 ? [-y, x, z] : [y, -x, z];
}

const faceOf = (i) => (i / 9) | 0;

// (position, normal) -> facelet index, for looking up where a rotated
// facelet lands. Position coords are -1..1, normal is a unit axis vector.
const LUT = new Int16Array(27 * 6).fill(-1);
for (let i = 0; i < 54; i++) {
  const px = POS[i * 3];
  const py = POS[i * 3 + 1];
  const pz = POS[i * 3 + 2];
  const nx = NORM[i * 3];
  const ny = NORM[i * 3 + 1];
  const nz = NORM[i * 3 + 2];
  const slot = ((px + 1) * 3 + (py + 1)) * 3 + (pz + 1);
  const axis = nx !== 0 ? 0 : ny !== 0 ? 1 : 2;
  const sign = (nx || ny || nz) > 0 ? 1 : 0;
  LUT[slot * 6 + axis * 2 + sign] = i;
}

// PERM[f][j] = index of the facelet that moves to position j under a clockwise
// quarter turn of face f (clockwise as seen looking at the face). Clockwise
// from outside is -90 degrees about the outward axis, i.e. -val * 90 degrees
// about the positive axis, where val is the layer's coordinate value.
const LAYER = [[1, 1], [0, 1], [2, 1], [1, -1], [0, -1], [2, -1]]; // [axis, value]
const PERM = [];
for (let f = 0; f < 6; f++) {
  const ax = LAYER[f][0];
  const val = LAYER[f][1];
  const perm = new Int16Array(54);
  for (let i = 0; i < 54; i++) {
    let px = POS[i * 3];
    let py = POS[i * 3 + 1];
    let pz = POS[i * 3 + 2];
    let nx = NORM[i * 3];
    let ny = NORM[i * 3 + 1];
    let nz = NORM[i * 3 + 2];
    const coord = ax === 0 ? px : ax === 1 ? py : pz;
    if (coord === val) {
      const rp = rot90v(px, py, pz, ax, -val);
      const rn = rot90v(nx, ny, nz, ax, -val);
      px = rp[0]; py = rp[1]; pz = rp[2];
      nx = rn[0]; ny = rn[1]; nz = rn[2];
    }
    const slot = ((px + 1) * 3 + (py + 1)) * 3 + (pz + 1);
    const axis = nx !== 0 ? 0 : ny !== 0 ? 1 : 2;
    const sign = (nx || ny || nz) > 0 ? 1 : 0;
    perm[LUT[slot * 6 + axis * 2 + sign]] = i;
  }
  PERM.push(perm);
}

function applyPerm(state, perm) {
  const out = new Array(54);
  for (let j = 0; j < 54; j++) out[j] = state[perm[j]];
  return out;
}

// ---------------------------------------------------------------- orientations
// A whole-cube rotation as a facelet permutation (same convention as PERM),
// plus the face maps it induces: rotFace[g] is the face g's stickers move to,
// moveFace[f] is the face a turn of f in the rotated frame turns originally.
// The solver runs in three orientations (phase-2 axis U/D, R/L, F/B) and
// keeps the shortest solution; a cube's hardness varies a lot by axis.
function rotPerm(axis, dir) {
  const perm = new Int16Array(54);
  for (let i = 0; i < 54; i++) {
    const rp = rot90v(POS[i * 3], POS[i * 3 + 1], POS[i * 3 + 2], axis, dir);
    const rn = rot90v(NORM[i * 3], NORM[i * 3 + 1], NORM[i * 3 + 2], axis, dir);
    const slot = ((rp[0] + 1) * 3 + (rp[1] + 1)) * 3 + (rp[2] + 1);
    const ax = rn[0] !== 0 ? 0 : rn[1] !== 0 ? 1 : 2;
    const sign = (rn[0] || rn[1] || rn[2]) > 0 ? 1 : 0;
    perm[LUT[slot * 6 + ax * 2 + sign]] = i;
  }
  return perm;
}

function orientation(axis, dir) {
  if (axis === null) return { perm: null, rotFace: [0, 1, 2, 3, 4, 5], moveFace: [0, 1, 2, 3, 4, 5] };
  const perm = rotPerm(axis, dir);
  const inv = new Int16Array(54);
  for (let j = 0; j < 54; j++) inv[perm[j]] = j;
  const rotFace = new Array(6);
  for (let g = 0; g < 6; g++) rotFace[g] = (inv[9 * g + 4] / 9) | 0;
  const moveFace = new Array(6);
  for (let g = 0; g < 6; g++) moveFace[rotFace[g]] = g;
  return { perm, rotFace, moveFace };
}

// Identity (phase-2 axis U/D), rotate about the F/B axis (axis R/L),
// rotate about the R/L axis (axis F/B).
const ORIENTS = [orientation(null), orientation(2, 1), orientation(0, 1)];

// The cube as seen in orientation o: rotate the facelets, then relabel the
// colours by the face map, so the centres sit on their own faces again.
function reorient(facelets, o) {
  if (o.perm === null) return facelets;
  const moved = applyPerm(facelets.split(''), o.perm);
  let out = '';
  for (let j = 0; j < 54; j++) out += FACES[o.rotFace[FACES.indexOf(moved[j])]];
  return out;
}

// A solution found in orientation o, back in the original frame (move numbers).
function mapBack(moves, o) {
  if (o.perm === null) return moves;
  return moves.map((m) => o.moveFace[(m / 3) | 0] * 3 + (m % 3));
}

// ---------------------------------------------------------------- cubie slots
// Corner slots in URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB order; edge slots in
// UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR order.
const CORNER_POS = [[1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1], [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1]];
const EDGE_POS = [[1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1], [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1], [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1]];

function faceletsAtPos(p) {
  const out = [];
  for (let i = 0; i < 54; i++) {
    if (POS[i * 3] === p[0] && POS[i * 3 + 1] === p[1] && POS[i * 3 + 2] === p[2]) out.push(i);
  }
  return out;
}

// Corner triple: the three facelets in cyclic order as seen from outside,
// along the corner's diagonal (sorted by angle around the diagonal), rotated
// so the U/D facelet comes first. Cyclic order matters: a cubie's colours
// then always read as a rotation of its home triple, never a reflection.
// Edge pair: U/D facelet first if there is one, else F/B, else R/L.
function prio(f) {
  return f === 0 || f === 3 ? 0 : f === 2 || f === 5 ? 1 : 2;
}
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const CF = CORNER_POS.map((p) => {
  const fs = faceletsAtPos(p);
  const u = cross(p, [1, 0, 0]);
  const v = cross(p, u);
  const angle = (i) => {
    const n = [NORM[i * 3], NORM[i * 3 + 1], NORM[i * 3 + 2]];
    return Math.atan2(dot(n, v), dot(n, u));
  };
  fs.sort((a, b) => angle(a) - angle(b));
  const ud = fs.findIndex((i) => faceOf(i) === 0 || faceOf(i) === 3);
  return fs.slice(ud).concat(fs.slice(0, ud));
});
const EF = EDGE_POS.map((p) => faceletsAtPos(p).sort((a, b) => prio(faceOf(a)) - prio(faceOf(b)) || faceOf(a) - faceOf(b)));

// The colours of each home cubie, in its slot's facelet order.
const CORNER_COLOR = CF.map((fs) => fs.map((i) => FACES[faceOf(i)]).join(''));
const EDGE_COLOR = EF.map((fs) => fs.map((i) => FACES[faceOf(i)]).join(''));

const SOLVED = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';

// Facelet string -> cubie state {cp, co, ep, eo}, or null if invalid.
function parseFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  const seenC = new Set();
  const seenE = new Set();
  for (let i = 0; i < 8; i++) {
    const fl = CF[i];
    let ori = 0;
    while (ori < 3 && s[fl[ori]] !== 'U' && s[fl[ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const ud = s[fl[ori]];
    const c1 = s[fl[(ori + 1) % 3]];
    const c2 = s[fl[(ori + 2) % 3]];
    let j = -1;
    for (let k = 0; k < 8; k++) {
      if (CORNER_COLOR[k][0] === ud && CORNER_COLOR[k][1] === c1 && CORNER_COLOR[k][2] === c2) { j = k; break; }
    }
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EF[i][0]];
    const b = s[EF[i][1]];
    let j = EDGE_COLOR.indexOf(a + b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.indexOf(b + a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------- cubie moves
// State S followed by move-cube M: the cubie now at slot `to` came from slot
// M.cp[to] / M.ep[to], carrying its orientation plus M's twist/flip there.
function mulState(st, m) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let to = 0; to < 8; to++) {
    const from = m.cp[to];
    cp[to] = st.cp[from];
    co[to] = (st.co[from] + m.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = m.ep[to];
    ep[to] = st.ep[from];
    eo[to] = (st.eo[from] + m.eo[to]) % 2;
  }
  return { cp, co, ep, eo };
}

// The 18 move deltas: move m = face*3 + power (0 quarter, 1 half, 2 prime).
const DELTA = [];
{
  const quarter = [];
  for (let f = 0; f < 6; f++) {
    const moved = applyPerm(SOLVED.split(''), PERM[f]).join('');
    const st = parseFacelets(moved);
    if (st === null) throw new Error('geometry error: face turn of solved cube does not parse');
    quarter.push(st);
  }
  for (let f = 0; f < 6; f++) {
    let d = quarter[f];
    DELTA.push(d);
    d = mulState(d, quarter[f]);
    DELTA.push(d);
    d = mulState(d, quarter[f]);
    DELTA.push(d);
  }
}
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------- coordinates
const Cnk = (n, k) => {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
};
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

// Corner twist: co[0] is the least significant base-3 digit (co[7] is fixed
// by the twist sum), and edge flip likewise with co[11] fixed by parity.
function twistOf(co) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
function coOfTwist(t) {
  const co = new Array(8);
  let s = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = t % 3;
    s += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
function flipOf(eo) {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}
function eoOfFlip(f) {
  const eo = new Array(12);
  let s = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = f % 2;
    s += eo[i];
    f = (f / 2) | 0;
  }
  eo[11] = s % 2;
  return eo;
}

// Slice coordinate: which 4 of the 12 edge slots hold slice cubies (8..11),
// ranked from the back, so the solved state has coordinate 0.
function sliceOf(ep) {
  const p = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) p.push(i);
  return Cnk(11 - p[3], 1) + Cnk(11 - p[2], 2) + Cnk(11 - p[1], 3) + Cnk(11 - p[0], 4);
}
function epOfSlice(s) {
  let rem = s;
  const r = new Array(4);
  for (let k = 4; k >= 1; k--) {
    let n = k - 1;
    while (Cnk(n + 1, k) <= rem) n++;
    r[k - 1] = n;
    rem -= Cnk(n, k);
  }
  const p = [11 - r[3], 11 - r[2], 11 - r[1], 11 - r[0]];
  const ep = new Array(12);
  let slice = 8;
  let plain = 0;
  for (let i = 0; i < 12; i++) ep[i] = p.includes(i) ? slice++ : plain++;
  return ep;
}

// Permutation index (Lehmer code) and its inverse.
function permIndex(p) {
  const n = p.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function permOfIndex(idx, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    p[i] = avail[q];
    avail.splice(q, 1);
    idx -= q * f;
  }
  return p;
}

// ---------------------------------------------------------------- move tables
// Phase-2 moves: U, U2, U', D, D2, D', R2, L2, F2, B2.
const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2FACE = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];
const ALL18 = [];
for (let m = 0; m < 18; m++) ALL18.push(m);
const ALL10 = [];
for (let k = 0; k < 10; k++) ALL10.push(k);

let T = null;

function buildMoveTables() {
  const twistMove = new Uint16Array(2187 * 18);
  const flipMove = new Uint16Array(2048 * 18);
  const sliceMove = new Uint16Array(495 * 18);
  const co = new Array(8);
  const co2 = new Array(8);
  const eo = new Array(12);
  const eo2 = new Array(12);
  const ep = new Array(12);
  const ep2 = new Array(12);
  for (let t = 0; t < 2187; t++) {
    const c = coOfTwist(t);
    for (let i = 0; i < 8; i++) co[i] = c[i];
    for (let m = 0; m < 18; m++) {
      const d = DELTA[m];
      for (let to = 0; to < 8; to++) co2[to] = (co[d.cp[to]] + d.co[to]) % 3;
      twistMove[t * 18 + m] = twistOf(co2);
    }
  }
  for (let f = 0; f < 2048; f++) {
    const e = eoOfFlip(f);
    for (let i = 0; i < 12; i++) eo[i] = e[i];
    for (let m = 0; m < 18; m++) {
      const d = DELTA[m];
      for (let to = 0; to < 12; to++) eo2[to] = (eo[d.ep[to]] + d.eo[to]) % 2;
      flipMove[f * 18 + m] = flipOf(eo2);
    }
  }
  for (let s = 0; s < 495; s++) {
    const e = epOfSlice(s);
    for (let i = 0; i < 12; i++) ep[i] = e[i];
    for (let m = 0; m < 18; m++) {
      const d = DELTA[m];
      for (let to = 0; to < 12; to++) ep2[to] = ep[d.ep[to]];
      sliceMove[s * 18 + m] = sliceOf(ep2);
    }
  }
  // Phase-2 tables: full corner perm, first-8 edge perm, slice perm.
  const cpMove2 = new Uint16Array(40320 * 10);
  const epMove2 = new Uint16Array(40320 * 10);
  const spMove2 = new Uint16Array(24 * 10);
  const p8 = new Array(8);
  const p8b = new Array(8);
  const full = new Array(12);
  const full2 = new Array(12);
  const p4b = new Array(4);
  for (let idx = 0; idx < 40320; idx++) {
    const p = permOfIndex(idx, 8);
    for (let i = 0; i < 8; i++) p8[i] = p[i];
    for (let i = 0; i < 8; i++) full[i] = p[i];
    for (let i = 8; i < 12; i++) full[i] = i;
    for (let k = 0; k < 10; k++) {
      const d = DELTA[P2[k]];
      for (let to = 0; to < 8; to++) p8b[to] = p8[d.cp[to]];
      cpMove2[idx * 10 + k] = permIndex(p8b);
      for (let to = 0; to < 12; to++) full2[to] = full[d.ep[to]];
      epMove2[idx * 10 + k] = permIndex(full2.slice(0, 8));
    }
  }
  for (let idx = 0; idx < 24; idx++) {
    const p = permOfIndex(idx, 4);
    for (let i = 0; i < 8; i++) full[i] = i;
    for (let i = 0; i < 4; i++) full[8 + i] = 8 + p[i];
    for (let k = 0; k < 10; k++) {
      const d = DELTA[P2[k]];
      for (let to = 0; to < 12; to++) full2[to] = full[d.ep[to]];
      for (let i = 0; i < 4; i++) p4b[i] = full2[8 + i] - 8;
      spMove2[idx * 10 + k] = permIndex(p4b);
    }
  }
  return { twistMove, flipMove, sliceMove, cpMove2, epMove2, spMove2 };
}

// ---------------------------------------------------------------- pruning tables
// Breadth-first distances over a combined coordinate (a, b), index a*nB + b,
// from the solved state, using the given moves (indices into stride-wide
// move tables). Unreached combinations stay -1 (a safe, weak bound).
function buildPrune(nA, nB, moveA, moveB, stride, moves) {
  const size = nA * nB;
  const table = new Int8Array(size).fill(-1);
  const queue = new Int32Array(size);
  table[0] = 0;
  queue[0] = 0;
  let head = 0;
  let tail = 1;
  while (head < tail) {
    const cur = queue[head++];
    const d = table[cur];
    const a = (cur / nB) | 0;
    const b = cur - a * nB;
    const baseA = a * stride;
    const baseB = b * stride;
    for (let i = 0; i < moves.length; i++) {
      const mv = moves[i];
      const nxt = moveA[baseA + mv] * nB + moveB[baseB + mv];
      if (table[nxt] === -1) {
        table[nxt] = d + 1;
        queue[tail++] = nxt;
      }
    }
  }
  return table;
}

let sliceTwist = null;
let sliceFlip = null;
let cornerSlice = null;
let edgeSlice = null;

// ---------------------------------------------------------------- search
// One hard phase-2 state must not eat a whole pass: each phase-2 call gets
// its own small node cap (DFS2_CAP); exceeding it abandons just that call.
const DFS2_CAP = 100000;

let nodesUsed = 0;
let nodeCap = 0;
let abortSearch = false;
let dfs2Cap = 0;
let dfs2Abort = false;
let solLen = 0;
const path = new Int8Array(32);
let initCp = null;
let initEp = null;

function phase2(base, depth, maxD, cpI, epI, spI, prevFace) {
  nodesUsed++;
  if (nodesUsed > nodeCap) {
    abortSearch = true;
    return false;
  }
  if (nodesUsed > dfs2Cap) {
    dfs2Abort = true;
    return false;
  }
  if (cpI === 0 && epI === 0 && spI === 0) {
    solLen = base + depth;
    return true;
  }
  if (depth === maxD) return false;
  const h = Math.max(cornerSlice[cpI * 24 + spI], edgeSlice[epI * 24 + spI]);
  if (h > maxD - depth) return false;
  for (let k = 0; k < 10; k++) {
    const f = P2FACE[k];
    if (f === prevFace) continue;
    if (prevFace >= 0 && f === OPP[prevFace] && f < prevFace) continue;
    path[base + depth] = P2[k];
    if (phase2(base, depth + 1, maxD, T.cpMove2[cpI * 10 + k], T.epMove2[epI * 10 + k], T.spMove2[spI * 10 + k], f)) return true;
    if (abortSearch || dfs2Abort) return false;
  }
  return false;
}

function phase1(depth, d1, totalL, t, f, s, prevFace) {
  nodesUsed++;
  if (nodesUsed > nodeCap) {
    abortSearch = true;
    return false;
  }
  const h = Math.max(sliceTwist[s * 2187 + t], sliceFlip[s * 2048 + f]);
  if (h > d1 - depth) return false;
  if (depth === d1) {
    if (t !== 0 || f !== 0 || s !== 0) return false;
    // In the phase-2 subgroup: replay the phase-1 path on the cubie state
    // to get the subgroup state's corner/edge/slice-perm coordinates.
    const cp = initCp.slice();
    const ep = initEp.slice();
    const cp2 = new Array(8);
    const ep2 = new Array(12);
    for (let i = 0; i < d1; i++) {
      const d = DELTA[path[i]];
      for (let to = 0; to < 8; to++) cp2[to] = cp[d.cp[to]];
      for (let to = 0; to < 12; to++) ep2[to] = ep[d.ep[to]];
      for (let to = 0; to < 8; to++) cp[to] = cp2[to];
      for (let to = 0; to < 12; to++) ep[to] = ep2[to];
    }
    const cpI = permIndex(cp);
    const epI = permIndex(ep.slice(0, 8));
    const spI = permIndex(ep.slice(8).map((v) => v - 8));
    // Iterative deepening on the phase-2 depth: a plain depth-first search
    // dives down its first branch before trying short completions, so it can
    // return a long finish when a short one exists from the same leaf.
    const d2min = Math.max(cornerSlice[cpI * 24 + spI], edgeSlice[epI * 24 + spI]);
    dfs2Cap = nodesUsed + DFS2_CAP;
    dfs2Abort = false;
    for (let d2 = d2min; d2 <= totalL - d1; d2++) {
      if (phase2(d1, 0, d2, cpI, epI, spI, -1)) return true;
      if (dfs2Abort || abortSearch) break;
    }
    return false;
  }
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (prevFace >= 0 && face === OPP[prevFace] && face < prevFace) continue;
    path[depth] = m;
    if (phase1(depth + 1, d1, totalL, T.twistMove[t * 18 + m], T.flipMove[f * 18 + m], T.sliceMove[s * 18 + m], face)) return true;
    if (abortSearch) return false;
  }
  return false;
}

function verifySolution(st, moves) {
  let cur = { cp: st.cp.slice(), co: st.co.slice(), ep: st.ep.slice(), eo: st.eo.slice() };
  for (const m of moves) cur = mulState(cur, DELTA[m]);
  return cur.cp.every((v, i) => v === i) && cur.co.every((v) => v === 0) && cur.ep.every((v, i) => v === i) && cur.eo.every((v) => v === 0);
}

// Node allowances per total length L.
const CAPS = { 16: 750000, 17: 1500000, 18: 3000000, 19: 5625000, 20: 7500000, 21: 7500000, 22: 7500000, 23: 7500000, 24: 11250000 };

// One pass: any verified solution of total length at most L, or null.
// Deterministic: the node budget, never the clock, cuts the search off.
// Phase-1 depth is tried from its lower bound upward, so short phase-1
// prefixes (and hence short totals) are found first.
function solveOriented(facelets) {
  const st = parseFacelets(facelets.trim());
  if (st === null) throw new Error('cube.txt names no cube');
  if (st.cp.every((v, i) => v === i) && st.co.every((v) => v === 0) && st.ep.every((v, i) => v === i) && st.eo.every((v) => v === 0)) return [];
  initCp = st.cp;
  initEp = st.ep;
  const t0 = twistOf(st.co);
  const f0 = flipOf(st.eo);
  const s0 = sliceOf(st.ep);
  const h1 = Math.max(sliceTwist[s0 * 2187 + t0], sliceFlip[s0 * 2048 + f0]);
  // Increasing total length; the first L that yields a solution wins.
  for (const L of [16, 17, 18, 19, 20, 21, 22, 23, 24]) {
    nodesUsed = 0;
    nodeCap = CAPS[L];
    abortSearch = false;
    const d1max = Math.min(12, L);
    for (let d1 = h1; d1 <= d1max; d1++) {
      if (phase1(0, d1, L, t0, f0, s0, -1)) {
        const sol = Array.from(path.subarray(0, solLen));
        if (verifySolution(st, sol)) return sol;
      }
      if (abortSearch) break;
    }
  }
  return null;
}

// Solve in all three orientations and keep the shortest verified solution.
function solveCube(facelets) {
  const st = parseFacelets(facelets.trim());
  if (st === null) throw new Error('cube.txt names no cube');
  let best = null;
  for (const o of ORIENTS) {
    let sol = null;
    try {
      sol = solveOriented(reorient(facelets.trim(), o));
    } catch {
      sol = null;
    }
    if (sol === null) continue;
    const mapped = mapBack(sol, o);
    if (!verifySolution(st, mapped)) continue;
    if (best === null || mapped.length < best.length) best = mapped;
  }
  return best;
}

// ---------------------------------------------------------------- main
function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  T = buildMoveTables();
  sliceTwist = buildPrune(495, 2187, T.sliceMove, T.twistMove, 18, ALL18);
  sliceFlip = buildPrune(495, 2048, T.sliceMove, T.flipMove, 18, ALL18);
  cornerSlice = buildPrune(40320, 24, T.cpMove2, T.spMove2, 10, ALL10);
  edgeSlice = buildPrune(40320, 24, T.epMove2, T.spMove2, 10, ALL10);
  for (const id of readdirSync(I).sort()) {
    let st;
    try {
      st = statSync(join(I, id));
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8');
    let moves = null;
    try {
      moves = solveCube(facelets);
    } catch {
      moves = null;
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), (moves ?? []).map(moveName).join(' ') + '\n');
  }
}

main();
