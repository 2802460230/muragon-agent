# Yes gate on real confirmations (SGD test split, Services domain)

300 replies to "please confirm" (226 yes, 74 no). A false yes books what the person said no to; a missed yes costs one more question.

| Setup | False yes (95% CI) | Missed yes (95% CI) | Accuracy | Model calls | Median ms | Cost |
|---|---|---|---|---|---|---|
| Word list only | 0.0% (0.0%–4.9%) | 88.1% (83.2%–91.7%) | 33.7% | 0 | – | $0 |
| Model alone (qwen/qwen4-35b-a3b) | 0.0% (0.0%–4.9%) | 18.6% (14.1%–24.2%) | 86.0% | 300 | 818 | $0.0218 |
| Full gate (qwen/qwen4-35b-a3b) | 0.0% (0.0%–4.9%) | 19.9% (15.2%–25.6%) | 85.0% | 248 | 988 | $0.0201 |

Full gate with qwen/qwen4-35b-a3b: decided by model 248, word list 27, code 25.

