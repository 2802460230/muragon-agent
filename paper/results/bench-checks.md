# Code check timings

2000 iterations each after 500 warm-up, Node v22.23.5, linux. Microseconds (1 ms = 1,000 µs).

| Check | Median µs | 95th percentile µs |
|---|---|---|
| Reply rules (prices, times, booking claims and the rest) | 9.8 | 16.1 |
| Grounding: a detail is written in the message | 0.9 | 1.6 |
| Confirmation: plain yes | 0.8 | 1.3 |
| Confirmation: acknowledgement only | 0.4 | 0.7 |
| Confirmation: time in the reply isn't the proposal's | 4.1 | 6.4 |
| Action: the time is a real, free visit window | 189.9 | 318.6 |
