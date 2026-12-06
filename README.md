[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/nimonandang15/rubiks-cube-solver-20261206/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/nimonandang15/rubiks-cube-solver-20261206/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

# Rubik's Cube Solver

A from-scratch Kociemba two-phase solver for the 3×3×3 Rubik's Cube, in a single TypeScript file with no dependencies and no network access.

The cube is modelled on facelets first: each facelet's 3D position and outward normal come from the net layout, and a face turn rotates the facelets of that layer by 90 degrees. Cubie coordinates (corner twist, edge flip, slice positions, corner and edge permutations) are read off the facelets, and the 18 move deltas in cubie form are derived by applying each facelet permutation to the solved cube, so the two models agree by construction. Move tables and four pruning tables (slice × twist, slice × flip, corner-perm × slice-perm, edge-perm × slice-perm) are built at startup by breadth-first search from the solved state — no tables are shipped.

Search runs a depth-first phase-1 search over twist/flip/slice coordinates only (no cubie arrays per node) for total length L = 16, 17, …, 24, and whenever a node lies in the phase-2 subgroup an iterative-deepening phase-2 search over corner/edge/slice-perm coordinates tries to finish within the remaining moves, shortest completion first. The first L that yields a verified solution wins. The whole search runs in three orientations (phase-2 axis U/D, R/L, F/B — the same cube with a different face called U) and keeps the shortest solution, since a cube's hardness varies a lot by axis.

Everything is deterministic: every search is cut off by a node budget, never by the wall clock, so two runs on the same set produce byte-identical output.

Practice results on the kit's 10-cube practice set: score **677,154** vs the house baseline's 585,405, **10/10 cubes solved**, mean solution length **19.5 moves** (half-turn metric), wall about **20 s** of the 60 s budget. On five extra randomly drawn sets of the same distribution the mean score is about 697,000.

## Run it

Requires Node 22 (the grader runs Node 22.23.4; Node strips the TypeScript types natively).

```sh
node main.ts
```

The solver reads `/input/<id>/cube.txt` for every instance id in `/input` (`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths) and writes `/output/<id>/solution.txt` with the moves separated by spaces, creating each output directory itself.

## Competition

Built for the make.fun bounty [rubiks-cube-solver-01-run-20261206](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206) ($150 pot, deadline 2026-12-08T00:00:00Z).

## License

MIT — see [LICENSE](LICENSE).
