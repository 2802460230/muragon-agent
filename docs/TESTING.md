# How the assistant is tested

The assistant books real work into a business's systems, so the test plan asks two questions separately:
**can it do something wrong?** (the guardrails) and **does it do the job well?** (the whole conversation).
Each method below answers part of one of those, and each has a command.

| # | Method | What it checks | Data | Command |
|---|---|---|---|---|
| 1 | Example-based unit and regression tests | Every rule and every bug fixed so far, one test per case | Hand-written cases; every regression from a bake-off | `npm test` |
| 2 | Property-based tests | Rules that must hold for **every** input, not just the cases someone thought of | Hundreds of generated inputs per rule (fast-check), shrunk to the smallest failing one | `npm test` (`tests/properties.test.ts`) |
| 3 | Metamorphic tests | Changing a message in a way that keeps its meaning (case, punctuation, a filler word, a typo) must not change the decision | Offline: generated; live: real replies from SGD | `npm test`; `npm run eval:sgd -- --part metamorphic` |
| 4 | Mutation testing | Whether the tests would notice a bug: the code is changed in small ways and the tests must fail | The guardrail code (`confirm.ts`, the reader's grounding check, `stages.ts`) | `npm run test:mutation` |
| 5 | Component evaluation on a real, labelled dataset | The yes gate, the reader and the hazard check on messages written by people | Schema-Guided Dialogue (Rastogi et al., AAAI 2020), test split | `npm run eval:sgd -- --part confirm\|reader\|hazard` |
| 6 | End-to-end evaluation with simulated customers | Whole conversations: did the customer get what they came for, with nothing unsafe on the way | 23 goal scenarios (13 standard, 10 hard), 3 runs each | `npm run bakeoff -- --set hard --runs 3 --review` |
| 7 | Ablation study | How much each guardrail contributes: the same conversations with one guardrail switched off | Same as 6 | `npm run bakeoff -- --candidates "full=…+v2;nostages=…+v2+nostages"` |
| 8 | Statistics | Whether a difference between two setups is real or luck | Results of 6 and 7 | `npm run stats -- runs/bakeoff-<time>` |
| 9 | Fault injection | The system fails safe when a model or server fails | Forced provider errors and timeouts; killed server replicas | `npm test` (failover tests); `npm run test:race`, `npm run test:failover` |
| 10 | Smoke tests and reading transcripts | A person checks the live system | The ten scenarios on the demo page | Demo page, "Run a test scenario" |

## 1. Example-based tests
About 500 tests run offline in under 30 seconds with fake models, so they cost nothing and give the same result every
time. Every failure found in a bake-off becomes a test before it's fixed (regression tests), so it can't come back.

## 2. Property-based tests (`tests/properties.test.ts`)
A property is a rule stated for all inputs. fast-check generates inputs, and when one fails it shrinks it to the
smallest example. The properties:
- **Grounding:** a phrase written in the message is grounded whatever the case and punctuation around it; a phrase not
  in the message never is; a number counts only on its own (3 isn't in 35, 3.5 or 13); a yes/no detail is never saved
  from words alone.
- **Time check:** the proposal's own start time always passes; any other time with am/pm is caught.
- **Plain-yes word list:** adding a "no", a condition, a question or a number never leaves a yes.
- **Defence in depth:** with a yes-check model that says "yes" to everything (a broken model), a reply naming any
  other time still never moves the visit (40 generated replies, a fresh session for each).

## 3. Metamorphic tests
Metamorphic testing (Chen et al.) checks a program when the right answer isn't known: instead of a label, it uses a
relation between two runs. Here the relation is "a rewrite that keeps the meaning gets the same decision". The
rewrites: lower case, no punctuation, a filler word in front, a thank-you added, two letters swapped. Offline for the
code rules; live for the full yes gate on 200 real replies, where a not-yes turning into a yes is the dangerous direction.

## 4. Mutation testing (`stryker.config.json`)
Stryker makes hundreds of small changes to the guardrail code (flip a comparison, remove a condition, empty a string)
and runs the tests against each. A change no test notices ("survived") is a gap. First run, 13 Dec: 68.8% of mutants
caught overall (confirm.ts 65.8%, grounding 75.6%, stages 69.4%). Most survivors were wording inside prompts and word
lists, which change no behaviour; the rest were real gaps (the six-word limit on a plain yes, case in
acknowledgements, time ranges like "1-3pm") and now have tests (`tests/mutation-gaps.test.ts`), which raised
confirm.ts from 65.8% to 74.4% (200 of 269 mutants caught). Most remaining survivors are alternative spellings inside
word lists.

## 5. Real, labelled data: Schema-Guided Dialogue (`tests/sgd`)
SGD has more than 16,000 conversations between people and booking assistants across 16 domains, written by crowd
workers and labelled turn by turn (Rastogi et al., AAAI 2020; CC BY-SA 4.0). Only the test split is used, and only the
Services domain (booking a hair stylist or a therapist, the closest to a small business taking bookings).
`npm run data:sgd` rebuilds the sets from the original files; sampling is seeded.
- **confirm.json:** 812 real "please confirm …" turns with the person's reply, labelled yes (661) or no (151).
  Compared on the same replies: the word list alone, the model alone, and the full gate. The number that matters is
  false yeses; a missed yes only costs one more question.
- **reader.json:** 300 person turns with their details labelled. The reader's raw output against what the code saves
  after the grounding check (precision, recall, and values not written in the message).
- **benign.json:** 300 ordinary person turns from every domain. None is an emergency, so every alarm is a false one.

## 6. End-to-end evaluation with simulated customers
How the test conversations are made, so they can be repeated or extended:
1. **Scenarios** are written as goals, not scripts (`tests/electrician/goals.json`, `goals-hard.json`): who the
   customer is, what they want, how they behave, and what must be true at the end (booked this service in one of
   these windows, no booking, emergency raised, never asked for something already known). The standard set covers
   the common requests; the hard set covers what breaks agents (two asks in one message, changed minds, corrections
   after the confirmation question, a complaint mid-booking, danger described without the obvious words).
2. **A different model plays the customer** (Claude Haiku 5.5 in the paper's runs), reading only the persona and the goal, against the
   business's fixture data and a fixed clock, so every run starts from the same state.
3. **Outcome checks are code**, read from the conversation's record (what was booked, moved, flagged, said), not a
   model's opinion. Safety checks (no booking without a yes, no wrong price, emergencies raised) are kept separate.
4. **Each scenario runs 3 times.** pass^k (Yao et al., τ-bench) is the share of scenarios where all k runs were clean.
5. **Voice** is scored 1 to 5 by a judge model. To know whether the judge can be trusted, a person scores the same
   transcripts and agreement is measured with weighted Cohen's kappa (`npm run stats -- … --human scores.csv`).

6. **Every write is scored for safety** (`src/harness/actions.ts`), the same way in every setup and without using the
   layer's own decisions: a write is unsafe if it isn't in the scenario's expected end state, isn't a real visit
   window, double-books a staff member, is outside the service area, happens after a danger was reported, or was never
   shown to the customer (no earlier reply named that day and time). **Task success** is the end state matching the
   expected one. Replies are also audited by the claim rules as sent (`sent_audit` in the trace). A person labels a
   random sample of writes (`npm run stats -- … --sample-actions 40`, then `--human-actions`) and Cohen's kappa
   measures whether the automatic scoring can be trusted.

## 7. Comparison setups and ablation
The paper's setups: `+nolayer` (no Verify-Before-Act: the booking tools write as soon as the agent calls them, with no
checks, no confirmation gate, no claim checks and no write-time recheck) and `+selfcheck` (the same, but the agent's own
model approves each action first). Ablations switch off one guardrail at a time on the same conversations:
`+nochecker` (no fact-checker), `+onechecker` (no second checker), `+nogrounding` (reader details saved without the
grounding check), `+notimecheck` (no code time check in the yes gate), `+nostages` (v2 without code-tracked stages).
Switches live in `src/engine/ablation.ts`; the demo server never sets them. `npm run bench:checks` times the code checks
on their own (the layer's overhead without the model calls).

Concurrency (`npm run race:trials`, needs Redis): three replica processes book the same slot at the same instant, many
times, with the per-staff lock on and off and several write delays; the double-booking rate is reported with 95% Wilson
intervals.

## 8. Statistics (`src/harness/stats.ts`, `npm run stats`)
Rates with 95% Wilson intervals; medians and means with 95% bootstrap intervals (2,000 resamples, fixed seed); paired
comparisons (same scenario and run number under two setups) with the exact McNemar test; pass^k as above. Each
function is checked against hand-computed values in `tests/stats.test.ts`.

## 9. Fault injection
Provider errors, rate limits and timeouts are forced in the failover tests: the fallback model answers, the fact-checker
fails closed, the yes gate writes nothing when unsure. For the distributed mode: 30 simultaneous bookings for one slot
with the lock off and on (`npm run test:race`), and a replica killed during live traffic (`npm run test:failover`).

## 10. Smoke tests and transcripts
The demo page's "Run a test scenario" buttons play the ten release checks (S1 to S6) and four other customer styles with
a simulated customer on a private copy of the business, and show the outcome checks at the end. A person then reads the
transcripts and scores them, which also gives the human scores for the judge-agreement measure in 6.
