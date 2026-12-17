# Results behind the paper and report

Every number in the paper comes from a file in this folder. Commands are run from the repo root.

| Result | File | Produced by |
|---|---|---|
| Main experiment, GLM-5.3-flash: no layer, self-check, Verify-Before-Act (20 Taskmaster scenarios x 2 runs) | `taskmaster-glm/runs.jsonl` (one line per conversation), `report.md`, `summary.json` | `npm run bakeoff -- --set taskmaster` |
| Main experiment, Claude Sonnet 5.5: no layer, Verify-Before-Act (x 1 run) | `taskmaster-sonnet/` | same, Sonnet candidates |
| Tables in the paper (completed runs only; runs stopped by the provider's credit limit left out) | `taskmaster-*/stats-completed.md` | `npm run stats -- <dir> --baseline vba --completed --out stats-completed.md` |
| Same statistics with every run, errors counted as failures | `taskmaster-*/stats.md` | as above without `--completed` |
| Yes gate on SGD (word list, model only, full gate) | `sgd/confirm-gate.md`, `.json` | `npm run eval:sgd` |
| Reader and grounding on SGD | `sgd/reader.md`, `.json` | `npm run eval:sgd` |
| Race trials: lock off vs on, 4 write delays | `race-trials.md`, `.jsonl` | `npm run race:trials` |
| Code-check timings | `bench-checks.md` (cloud), `bench-checks-laptop.md` (author's laptop) | `npm run bench:checks` |
| Mutation testing of the yes gate after the 14 added tests (200 of 269 killed, 74.4%) | `mutation-gate/report.html` | `npx stryker run` on the gate files |

Not kept: the per-conversation traces (about 35 MB, on the author's laptop under `runs/`), and the first whole-project mutation report (68.8% of 735), which the gate run overwrote.

The finished paper and report are in `../final/`.
