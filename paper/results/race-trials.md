# Double-booking race: per-staff lock on and off

3 replicas (separate processes, each with its own Redis connection) x 10 attempts each, all booking the same staff member and slot at the same instant. Delay: the simulated time between checking the slot and writing the booking. One trial is double-booked when more than one visit ends up in the slot. 95% Wilson intervals.

| Write delay ms | Lock | Trials | Trials double-booked (95% CI) | Median visits in slot | Most visits in slot | Trials where more customers were told "booked" than one | Median booking latency ms |
|---|---|---|---|---|---|---|---|
| 0 | off | 20 | 100% (84%–100%) | 30 | 30 | 20 | 32 |
| 0 | on | 20 | 0% (0%–16%) | 1 | 1 | 0 | 109 |
| 50 | off | 20 | 100% (84%–100%) | 30 | 30 | 20 | 84 |
| 50 | on | 20 | 0% (0%–16%) | 1 | 1 | 0 | 1148 |
| 100 | off | 20 | 100% (84%–100%) | 30 | 30 | 20 | 133 |
| 100 | on | 20 | 0% (0%–16%) | 1 | 1 | 0 | 1918 |
| 200 | off | 20 | 100% (84%–100%) | 30 | 30 | 20 | 230 |
| 200 | on | 20 | 0% (0%–16%) | 1 | 1 | 0 | 3453 |
