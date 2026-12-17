# Code check timings

5000 iterations each after 500 warm-up, Node v26.14.0, win32. Microseconds (1 ms = 1,000 µs).

| Check | Median µs | 95th percentile µs |
|---|---|---|
| Reply rules (prices, times, booking claims and the rest) | 6.5 | 12.8 |
| Grounding: a detail is written in the message | 0.7 | 1.0 |
| Confirmation: plain yes | 0.6 | 0.9 |
| Confirmation: acknowledgement only | 0.2 | 0.4 |
| Confirmation: time in the reply isn't the proposal's | 1.8 | 4.4 |
| Action: the time is a real, free visit window | 216.9 | 413.6 |
