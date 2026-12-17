# Reader on real messages (150 person turns with labelled details)

Raw: every detail the reader returned. Saved: what the code keeps after checking each value is written in the message (the system's actual behaviour). A detail counts as right when its slot and words match the label.

| Model | Setup | Precision | Recall | F1 | Values not written in the message |
|---|---|---|---|---|---|
| qwen/qwen4-35b-a3b | Reader alone | 90.6% | 89.7% | 90.2% | 21 of 192 |
| qwen/qwen4-35b-a3b | Reader + grounding check | 90.1% | 79.4% | 84.4% | 0 of 171 |
