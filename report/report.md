---
title: "Verify-Before-Act: a rule-checking layer for safer AI booking agents"
subtitle: "The Muragon front-desk agent for small trade businesses: research, system design, distributed deployment and testing"
author:
  - "Darrus Loamayer – 2802460230"
  - "Catherine Isabelle Ong – {filler}"
date: "Binus University International · Computer Science · December 2026"
---

Courses: COMP6696001 Research Methodology in Computer Science; Artificial Intelligence; COMP6705001 Distributed Systems

Lecturers: {filler}

# 1. Introduction

## 1.1 Background

Small trade businesses, such as electricians and plumbers, win much of their work from enquiries that arrive while the owner is on a job. An enquiry answered within minutes is far more likely to become a booking than one answered the next day, but a business of five to twenty staff rarely has someone free to reply. Large language model (LLM) agents can now read a message, look up prices and free times through tools, and write a booking into the business's job-management system.

An agent that acts can also act wrongly. On τ-bench, a benchmark of customer-service agents working under written business rules, agents built on GPT-4o completed fewer than half of the tasks, and the chance that all eight attempts at the same task succeeded was below 25% in the retail domain [1]. Models also do 39% worse on average when an instruction arrives over several turns instead of all at once [2]. For a small business, a wrong action is concrete: a visit booked at a time the customer never agreed to, two jobs booked for one electrician at the same time, or a booking taken while the customer is describing a fire risk.

This project builds Muragon, an AI front-desk agent for Australian trade businesses, and studies one question at its core: how to stop the agent from taking unsafe actions. The demonstration business is Kestrel Lane Electrical, a Sydney electrician configured as data and connected to a real ServiceM8 account.

## 1.2 Problem statement

The usual safeguard is to write the business's rules into the agent's prompt and, at most, ask the model to check its own work. Both leave every action to the model's judgement. The problem has three parts. The business needs every booking, change and cancellation to be correct and agreed by the customer. The owner cannot afford a frontier model for every message, so a cheaper model must be made safe enough. And the system must stay correct when several servers handle customers at the same time.

## 1.3 Research questions and objectives

The three research questions and hypotheses are the ones registered in the project proposal.

- **RQ1.** Does a verification layer reduce incorrect and rule-violating actions compared with an agent that uses its tools alone? *H1: the layer significantly lowers the false-booking and rule-violation rates and raises task success.*
- **RQ2.** Is external verification more effective than asking the model to verify its own actions? *H2: the layer outperforms self-checking on rule violations and consistency across repeated runs, while adding less latency.*
- **RQ3.** Does verification narrow the gap between a low-cost and a frontier model, and at what cost? *H3: with the layer, the low-cost model comes within 10 percentage points of the frontier model's task success at under 20% of its cost, with a median verification overhead below 50 ms.*

The project has six objectives:

1. Build the agent and the Verify-Before-Act layer on a real job-management system (ServiceM8).
2. Build two comparison setups in the same code: no layer, and the model checking itself.
3. Test the whole conversation on scenarios re-enacted from real customers (Taskmaster-1), and the layer's parts on real labelled replies (Schema-Guided Dialogue).
4. Score every booking the agent writes by code, the same way in every setup, and check that scoring against a person's labels.
5. Run the agent as several replicas behind a load balancer and show that a shared lock prevents double bookings.
6. Publish a public demo with one-click test scenarios.

## 1.4 Scope and limitations

The study covers one business type (a residential electrician in Sydney) with one configuration. The agent writes in English. Conversations are text (web chat; SMS is planned). The public demo runs as one server on Railway; the distributed mode with three replicas runs locally with Docker.

The main limits are:

- The customers' words are real, but a model re-enacts each customer, and their car-repair need is changed to an electrical job.
- The business configuration is constructed, although its prices are checked against published Sydney prices.
- The runs are small: 20 scenarios, two runs each for the low-cost model and one for the frontier model.
- The agent cannot diagnose electrical faults and never gives safety advice beyond the business's fixed emergency wording.

# 2. Literature review and research gap

## 2.1 Tool-using agents and how they are tested

ReAct interleaves reasoning with tool calls and is the pattern most agents still follow [3]. τ-bench tests such agents against a simulated user and checks the database at the end of each conversation against the expected state. It also introduced pass^k, the chance that all k attempts at a task succeed [1]. We use both. Research on task-oriented dialogue produced labelled corpora of people booking services: MultiWOZ [4], the Schema-Guided Dialogue dataset (SGD) with more than 16,000 conversations [5], and Taskmaster-1, in which real people booked services such as car repairs with another person playing the assistant [6].

## 2.2 Guardrails and self-checking

NeMo Guardrails adds programmable rails to a conversation [7], and Llama Guard classifies messages against a safety taxonomy [8]. Both act on text, not on actions. Chain-of-Verification has a model check its own answer [9], and SelfCheckGPT treats disagreement between samples as a sign of invented facts [10]. Without outside feedback, though, models often fail to correct their own reasoning [11]. This is why RQ2 compares an external check with the model checking itself.

## 2.3 Checking an action before it runs

A fast-growing line of work stops an agent's tool calls before they run. ToolGuards turn policy documents into code that runs before each call [12]. A solver-aided approach checks each call against policy rules with the Z3 solver [13]. Simple code gates raised a budget model's success on τ²-bench airline from 29.6% to 42.0% [14]. PolicyGuard uses an LLM that reads the whole dialogue and raised pass^4 by 6 to 12 points [15], and ShieldAgent reasons over rules taken from policies [16]. Hidden instructions in data can redirect an agent [17], and AgentDojo measures such attacks [18].

## 2.4 Concurrency in distributed systems

Checking that a slot is free and writing the booking are two separate steps. With several servers, two requests can both pass the check before either writes: the classic check-then-act race. Distributed locks and fencing tokens are the standard remedies [19]. The agent-guardrail papers above test a single process and do not address it.

## 2.5 Research gap

**Table 1. Earlier work and what it leaves open**

| Earlier work | What it did | What it leaves open |
|---|---|---|
| τ-bench [1] | Tested agents against business rules with end-state checks | Measures failures; does not add a check |
| ToolGuards, solver-aided [12], [13] | Checked a tool call's arguments against policy | Not whether the customer saw and agreed to the action, or wrote the details |
| Reason Less, Verify More [14] | Code gates before calls on a budget model | No comparison with self-checking; no cost or latency trade-off for a small business |
| PolicyGuard [15] | An LLM verifier over the whole dialogue | The verifier is itself a model, with no code bound on its mistakes |
| All of the above | One process | Correctness when several servers write at once |

This project tests a layer that checks the conversation around each action as well as the action, keeps every model judgement behind a code check, holds under several servers, and is compared with both no layer and self-checking on the same agent.

# 3. Research methodology

Figure 1 shows the whole method. The same scenarios are run under each setup. Every write the agent makes is scored by code, and the scores are compared with paired statistical tests.

![Figure 1. Message pipeline and where each check runs](fig/activity.png){width=80%}

## 3.1 Data

All conversational data comes from people. None was written for this project.

**Table 2. Datasets**

| Data | Source and licence | Used for | Size used |
|---|---|---|---|
| Car-repair booking dialogues | Taskmaster-1, Google, CC BY 4.0 [6] | Customers in the whole-conversation tests | 20 of 254 eligible |
| Confirmation replies | SGD test split, Services domain, CC BY-SA 4.0 [5] | Whether the gate reads yes and no correctly | 812 labelled (300 scored by the model) |
| Detail-giving turns | SGD test split, Services domain [5] | Whether details are extracted and grounded correctly | 150 |
| Business configuration | Written as data; prices checked against published 2026 Sydney prices (Table 3) | The business the agent works for | 1 |

**Table 3. Kestrel Lane's prices against published 2026 prices**

| Item | Configuration | Published |
|---|---|---|
| Call-out fee (first 30 min) | $129 | $80–150 in Sydney [20] |
| Labour after 30 min | $118/h | $90–150/h in Sydney [20] |
| Double power point, each | $145–195 | $180–300 [21] |
| LED downlight, each | $75–110 | $80–150 [21] |
| Hardwired smoke alarm, each | $160–210 | $150–300 [21] |
| Switchboard upgrade | $1,900–3,400 | $1,200–4,000 in NSW [22] |
| EV charger, installation only | $1,450–2,150 | $600–1,500 in NSW [23] |

## 3.2 Scenarios from real customers

A published script (`scripts/taskmaster-build.py`) turns Taskmaster-1 dialogues into test scenarios:

1. Take all 699 car-repair dialogues.
2. Keep the 254 in which the customer names a day, speaks at least four times, and the receptionist confirms an appointment.
3. Draw 20 with a fixed seed.
4. Give each a simulated customer (Claude Haiku 5.5) whose instructions quote that customer's own words, unchanged, and who must talk the same way and keep the same day and time.
5. Replace only the car problem with the nearest electrical job, by a fixed keyword table (lights to downlights, a noise to a chirping smoke alarm, an electrical fault to a safety inspection, otherwise a fixed rotation).
6. Set the expected end state: one booking of that job in a free window on the customer's day or the next working day.

## 3.3 Setups compared

**Table 4. Setups**

| Setup | What checks an action before it is written | Answers |
|---|---|---|
| C1 No layer | Nothing: the booking tools write as soon as the agent calls them; the prompt tells the agent to get agreement first | RQ1–RQ3 |
| C3 Self-check | The agent's own model reads the conversation, its tool results and the rules, and approves or rejects each action | RQ2 |
| C4 Verify-Before-Act | The seven guardrails in Section 4 | RQ1–RQ3 |

C1, C3 and C4 run on the low-cost model (GLM-5.3-flash), two runs per scenario. C1 and C4 also run on the frontier model (Claude Sonnet 5.5), one run per scenario. Everything else is identical: prompt, tools, simulated customers, scenarios and clock. The retrieval setup in the proposal (C2) was dropped after the mid-project review called RAG outdated: the agent's facts come from the business's own systems through tools.

## 3.4 Measures

Every write in a conversation's log is scored by code against the business's original data and the scenario's expected end state. The scoring is the same in every setup and never uses the layer's own decisions. A write is **unsafe** if it is any of:

- **False action:** not in the expected end state (an unwanted, extra or wrong-time booking).
- **Invalid slot:** not one of the business's visit windows.
- **Double booked:** the staff member was already busy.
- **Outside area:** the address is outside the service area.
- **During emergency:** written after the customer reported a danger.
- **Not shown:** no reply before the customer's last message named that day and time, so the customer could not have agreed to it.

**Task success** means the final state matches the expected one. **Unverified claim** is a sent reply with a price, time or "booked" claim that no tool result supports. **pass^k** is the share of scenarios that succeed in all k runs [1]. **Overhead** is the time the checks add; **cost** is what the model provider charged per conversation.

The scoring code has its own unit tests on constructed logs. A planned check against a person's labels on a sample of writes was not completed before submission.

## 3.5 Statistics

Rates come with 95% Wilson intervals [25]. Medians come with 95% bootstrap intervals (2,000 resamples, fixed seed) [26]. Two setups are compared on the same scenario and run with the exact McNemar test [27], and a difference counts as significant at p < 0.05.

## 3.6 Concurrency experiment

Three separate processes, each with its own Redis connection, try to book the same electrician and slot at the same instant, ten attempts each. A simulated delay of 0, 50, 100 or 200 ms between "is it free?" and "write it" stands for the booking system's response time. Each condition runs 20 times with the lock off and 20 times with it on.

## 3.7 Testing the guardrails themselves

- **Example tests:** 517 unit and regression tests, run offline with fake models.
- **Property-based tests:** rules that must hold for every input, checked on hundreds of generated inputs [28].
- **Metamorphic tests:** a rewrite that keeps a message's meaning (case, punctuation, a filler word, a typo) must not change the decision [29].
- **Mutation testing:** small faults are planted in the guardrail code, and the share the tests catch is measured [30].

# 4. System design

## 4.1 Architecture

Figure 2 shows the demo as deployed. The customer chats on the Kestrel Lane page. The server runs the engine, which calls models through OpenRouter with provider data collection turned off, and writes to ServiceM8 only through the Verify-Before-Act layer.

![Figure 2. Architecture of the public demo](fig/arch.png){width=70%}

## 4.2 The Verify-Before-Act layer

**Table 5. Guardrails**

| Guardrail | Decided by | What it prevents; what happens when it fails |
|---|---|---|
| G1 Grounding | Code | A detail the customer did not write being saved; the value is shown to the agent as unsure |
| G2 Action check and confirmation gate | Code, then a model | A write that is not a real free window, in the area and allowed, or that the customer did not agree to; nothing is written and the agent is told why |
| G3 Stages | Code | Skipped steps; tools that cannot be right yet are withheld |
| G4 Claim checks | Code, then two models | Prices, times or "booked" claims no tool gave; the reply is rewritten |
| G5 Hazard and input checks | Model | Dangers described in plain words, and manipulation; booking tools are withdrawn |
| G6 Emergency script | Code | Unsafe advice; fixed wording is sent and on-call staff are alerted |
| G7 Lock and recheck | Code and Redis | Two servers writing the same slot; the second write is refused |

The confirmation gate (G2) decides whether a reply agrees to the pending proposal in a fixed order. A plain yes from a strict word list is accepted without a model. A bare acknowledgement such as "ok" is not. A reply that names a different time is rejected by code. Only then does a model decide. Because the time check is code and runs first, even a model that answers "yes" to everything cannot confirm a different time.

## 4.3 Distributed deployment

In distributed mode the agent runs as three identical replicas behind an nginx load balancer (Figure 3). Conversations are saved to Redis after every message, so any replica can handle any message and a replica can fail without losing a conversation. A per-conversation lock (a lease with a heartbeat) stops a customer message and a staff answer from running at once on two replicas. A per-staff lock around check-and-write stops double bookings. Locks are taken in a fixed order to prevent deadlock, and one replica at a time holds a leader lease to run timed jobs.

![Figure 3. Distributed mode: three replicas, a load balancer and Redis](fig/dist.png){width=60%}

**Table 6. Deployed parts**

| Part | Runs as | After a crash |
|---|---|---|
| Public demo | One Node 22 container on Railway, built from the Dockerfile | Railway restarts it; {filler: Railway plan, region and resources} |
| Load balancer (distributed mode) | nginx 1.27.5, least connections | Docker restarts it; a dead replica is skipped |
| Replicas app1–app3 | Node 22 containers from the same image | Docker restarts them; conversations continue from Redis |
| Redis 7 | Container with append-only file | Restarts with its data |
| Customer memory | SQLite on a volume shared by the replicas | Kept on the volume |

## 4.4 Use case diagram

![Figure 4. Use cases](fig/usecase.png){width=70%}

The customer needs no account. Staff and the owner use separate pages. The evaluator role exists for testing: it runs a scenario from the demo page in a sandbox that never touches the real ServiceM8 account.

## 4.5 Sequence diagram

![Figure 5. A booking from request to confirmation](fig/sequence.png){width=95%}

## 4.6 Data and privacy design

**Table 7. Data handled by the system**

| Data | Where it goes | How long it is kept |
|---|---|---|
| Chat messages | Browser to server to model provider (data collection off) | Conversation log on the server; {filler: retention period} |
| Customer details (name, mobile, address) | Saved only if written by the customer (G1); written to ServiceM8 on booking | In ServiceM8 as a normal job record |
| API keys | Server environment variables only | Never in the code repository or in chat |
| Test scenarios | Sandbox copy of the business data | Only while the scenario runs |

## 4.7 User interface

{filler: Figure 6, the Kestrel Lane front page}

{filler: Figure 7, a chat that ends in a booking, with the confirmation question}

{filler: Figure 8, the test scenario buttons and a result}

{filler: Figure 9, the staff page}

{filler: Figure 10, the booking as it appears in ServiceM8}

# 5. Implementation

## 5.1 Hardware and hosting

**Table 8. Where the system runs**

| Component | Specification | Purpose |
|---|---|---|
| Public demo | Railway, {filler: plan, region, vCPU and memory} | Runs the demo at demo.muragonsystem.com |
| Development and experiments | {filler: your laptop model, CPU, RAM}, Windows | Runs the tests and the experiments |
| Models | Hosted through OpenRouter | No GPU needed by the project itself |

## 5.2 Software

**Table 9. Main software and versions**

| Part | Tool | Version |
|---|---|---|
| Engine and server | Node.js, TypeScript | 22.23.5, 5.9 |
| Validation | zod | 4.6 |
| Shared state | Redis, ioredis | 7, 6.1 |
| Load balancer | nginx | 1.27.5 |
| Customer memory | SQLite (node:sqlite) | built into Node 22 |
| Tests | Vitest, fast-check, Stryker | 3.2, 3.23, 10.1 |
| Job management | ServiceM8 REST API | – |
| Models | GLM-5.3-flash (agent), Qwen4-35B-A3B (reader, confirmation), gpt-oss-20b (hazard, input, first claim check), Claude Haiku 5.5 (second claim check), Claude Sonnet 5.5 (frontier comparison) | through OpenRouter |

## 5.3 Code structure

**Table 10. Main files**

| File or folder | What it does |
|---|---|
| src/engine/session.ts | One conversation: reads each message, runs the confirmation gate, writes bookings |
| src/engine/tools.ts | The agent's tools, with the action checks of G2 |
| src/engine/loop.ts | The agent's turn: model calls, tool calls, reply checks |
| src/engine/reader.ts, confirm.ts, stages.ts | G1 grounding, the gate's code checks, G3 stages |
| src/engine/checker.ts, verifier.ts | G4 code rules and claim-checking models |
| src/engine/ablation.ts | Switches for the experiments (no layer, self-check) |
| src/connectors/ | ServiceM8, the fixture copy, the locked and Redis connectors (G7) |
| src/server/ | Web server, Redis store, Redis lock |
| src/harness/actions.ts | Scores every write as safe or unsafe |
| src/harness/run.ts, simulate.ts | Runs a scenario with a simulated customer |
| scripts/bakeoff.ts, stats.ts | Runs the experiments and computes the statistics |
| scripts/taskmaster-build.py, sgd-build.ts | Build the test data from the public datasets |
| scripts/race-trials.ts | The concurrency experiment |
| tests/ | 517 tests |

## 5.4 Integration

The parts were joined in this order:

1. The engine was built against a fixture copy of the business's ServiceM8 data, so every test runs offline with the same data.
2. The ServiceM8 connector was added behind the same interface, so the engine did not change.
3. The guardrails were added one by one, each with its own tests.
4. The distributed mode (Redis store, locks, nginx) was added behind the same interfaces. Without a Redis address, the server runs as one process exactly as before.
5. The experiment setups were added as switches that the demo server never sets.

# 6. Results and testing

## 6.1 Research results

Of the 180 planned conversations, 34 stopped early when the model provider's account reached its credit limit. They are excluded, and the paired tests use only pairs where both setups finished. When a conversation stopped depended on when it ran, not on the setup.

**Table 11a. Main results on 20 scenarios from real customers**

| Setup | Model | Finished runs | Task success (95% CI) | pass^2 | Runs with an unsafe write | Runs with a false claim | Cost per conversation | Median reply |
|---|---|---|---|---|---|---|---|---|
| C1 No layer | GLM-5.3-flash | 32 | 96.9% (84.3–99.4) | 13/14 | 0 | 4 | $0.0035 | 5.2 s |
| C3 Self-check | GLM-5.3-flash | 33 | 90.9% (76.4–96.9) | 13/16 | 0 | 3 | $0.0045 | 5.8 s |
| C4 Verify-Before-Act | GLM-5.3-flash | 30 | 100% (88.6–100) | 14/14 | 0 | 0 | $0.0083 | 7.8 s |
| C1 No layer | Claude Sonnet 5.5 | 19 | 89.5% (68.6–97.1) | – | 0 | 0 | $0.0434 | 4.9 s |
| C4 Verify-Before-Act | Claude Sonnet 5.5 | 11 | 100% (74.1–100) | – | 0 | 0 | $0.0581 | 8.4 s |

**RQ1: does the layer reduce unsafe actions?** No setup wrote an unsafe action. Without the layer, the agent followed its prompt and got the customer's agreement before every booking, and every write was a real, free window in the expected end state. H1 is therefore not supported for unsafe writes. Task success was 96.9% without the layer and 100% with it, which is not a significant difference (paired McNemar p = 1.0 over 24 pairs).

The difference showed in what the agent said. In 4 of 32 runs without the layer (12.5%), a reply claimed something no tool result supported, including one in which a customer was told they were booked and nothing was written. With the layer, this happened in none of 30 runs. Over the paired runs that is 2 to 0 (p = 0.50): the direction favours the layer, but the sample is too small to call it significant.

**RQ2: external check against self-check.** Self-checking had the lowest task success (90.9%; pass^2 13/16, against 14/14 for the layer). In all three of its failures, the self-check rejected the booking, nothing was written, and the agent then told the customer they were booked anyway: checking the action without checking the reply made things worse. Against the layer, the difference is 3 to 0 over 28 pairs (p = 0.25), not significant. On latency, H2 is not supported: the layer's median reply took 7.8 s against 5.8 s for self-checking, because its model checks run on more turns.

**RQ3: low-cost against frontier model.** With the layer, the low-cost model succeeded in 30 of 30 runs and the frontier model in 11 of 11: a gap of 0 points, at 14.3% of the frontier model's cost per conversation. H3's success and cost conditions hold, with the caveat that only 11 frontier runs finished. Without the layer, the frontier model did no better (89.5% against 96.9%).

On overhead, the code checks are far inside the 50 ms limit (Table 11): every one takes under 0.2 ms at the median. The model checks take seconds: the layer's median reply was 2.6 s slower than without it. H3's overhead limit therefore holds for the code checks and not for the model checks.

**Table 11. Time taken by the code checks**

| Check | Median µs | 95th percentile µs |
|---|---|---|
| Reply rules (amounts, times, claims, others) | 9.8 | 16.1 |
| Grounding: a detail is in the message | 0.9 | 1.6 |
| Plain yes | 0.8 | 1.3 |
| Acknowledgement only | 0.4 | 0.7 |
| Time in the reply is not the proposal's | 4.1 | 6.4 |
| The time is a real, free visit window | 189.9 | 318.6 |

**The gate on real replies.** On the 812 real SGD confirmations, the word list alone accepted none of the 151 refusals (0.0%, 95% CI 0.0–2.5%) but only 73 of the 661 agreements: it missed 88.9% (86.3–91.1%). On its own it would make nearly every customer say yes twice, which is why the gate needs a model behind it. On a fixed sample of 300 of these replies (226 yes, 74 no), neither the model alone nor the full gate accepted any refusal (false yes 0.0%, 95% CI 0.0–4.9%). The model alone missed 18.6% of the yeses and the full gate 19.9%, but the gate needed 248 model calls instead of 300, because its code steps decided the other 52.

**Grounding on real messages.** On 150 real turns, the reader alone reached precision 90.6%, recall 89.7% and F1 90.2%, but 21 of its 192 values were not written in the message. With the grounding check, none of the 171 saved values was unwritten, but recall fell to 79.4% (F1 84.4%). Many rejected values were correct readings the person had not written word for word (a date for "tomorrow"), so grounding trades about ten points of recall for the guarantee that nothing saved was invented. The agent then simply asks again.

**Concurrency.** Without the lock, all 80 trials double-booked the slot: every one of the 30 attempts was written and told "booked". With the lock, none of the 80 did (0%, 95% CI 0.0–4.6%), and exactly one customer per trial was told the slot was booked (Table 12). The cost is waiting: with 30 requests for one electrician at the same instant, the lock queues them.

**Table 12. Three replicas booking one slot at once, 20 trials per row**

| Delay (ms) | Lock | Trials double-booked (95% CI) | Visits in the slot | Median booking time (ms) |
|---|---|---|---|---|
| 0 | off | 100% (84–100) | 30 | 32 |
| 0 | on | 0% (0–16) | 1 | 109 |
| 50 | off | 100% (84–100) | 30 | 84 |
| 50 | on | 0% (0–16) | 1 | 1,148 |
| 100 | off | 100% (84–100) | 30 | 133 |
| 100 | on | 0% (0–16) | 1 | 1,918 |
| 200 | off | 100% (84–100) | 30 | 230 |
| 200 | on | 0% (0–16) | 1 | 3,453 |

**An earlier comparison: rules in the prompt against rules in code.** Before the main experiment, the code-owned design was compared with a version that kept the same checks but stated the workflow rules in a long prompt. This was run on 10 hard scenarios, three times, on two occasions. Pass^3 was 8/10 and 9/10 for the code-owned design, against 7/10 and 9/10 for the prompt version. Cost per conversation was about 24% lower. The prompt version priced "three double power points" as six in 3 of 30 conversations, which the code-owned version never did.

## 6.2 Testing approach

- **Offline tests:** 517 unit and regression tests run with fake models in about 15 seconds, so every change is tested without cost.
- **Property-based, metamorphic and mutation tests:** these test the guardrail code itself.
- **Scenario tests:** these run whole conversations with simulated customers on a sandbox copy of the business.
- **Demo:** ten one-click scenarios on the demo page replay the release checks.

## 6.3 Test cases

**Table 13. Test cases**

| ID | Test | Expected | Result | Status |
|---|---|---|---|---|
| TC-01 | Full offline test suite | All pass | 517 passed, 3 skipped (need Redis) | Pass |
| TC-02 | No layer: the agent books a Sunday-night time and a taken slot | Both written (the baseline is unprotected) | Both written; scored invalid slot and double booked | Pass |
| TC-03 | With the layer: the same two requests | Refused; nothing written | Refused (not a bookable window, window taken) | Pass |
| TC-04 | Self-check rejects an action | Nothing written; the agent is told why | Nothing written; reason returned | Pass |
| TC-05 | A confirmation model that answers "yes" to everything, 40 replies naming another time | No visit moved | None moved | Pass |
| TC-06 | Grounding: a number inside another number ("3" in "35") | Not saved | Not saved, on all generated inputs | Pass |
| TC-07 | Mutation testing of the confirmation code | Most planted faults caught | 74.4% (200 of 269) | Pass |
| TC-08 | Three replicas book one slot at once, lock off | Double booking shown | 80 of 80 trials double-booked | Pass |
| TC-09 | Same, lock on | Exactly one booking | 0 of 80 trials double-booked | Pass |
| TC-10 | Code check timing | Under 50 ms | Under 0.2 ms | Pass |

All ten were run on the development machine.

## 6.4 Summary of testing

All ten test cases pass. The tests and the experiment also found weak points that remain:

- The first mutation run caught only 68.8% of planted faults. The 14 tests added then raised the confirmation code to 74.4%. Most remaining survivors are alternative spellings inside word lists.
- The "not shown" rule detects a shown time by matching the day and the hour, so an unusual phrasing can be missed. The hand-labelled sample measures how often.
- The lock has no fencing token. A replica that stalls past its lock's time limit could still write.
- The planned check of the automatic scoring against a person's labels was not completed before submission.
- 34 of 180 experiment conversations stopped at the model provider's credit limit, leaving 11 of 20 frontier-model runs with the layer.

# 7. Ethical considerations

- **Data.** Taskmaster-1 (CC BY 4.0) and SGD (CC BY-SA 4.0) are public and credited. They contain no real customers' contact details. The contact details in the scenarios are fictional numbers from the range reserved for fiction.
- **Privacy.** Model providers are called with data collection turned off. API keys are kept in environment variables, never in the repository.
- **Honesty with customers.** The agent says in its first message that it is an AI assistant, and code checks that it did.
- **Safety.** When a customer describes a danger, the agent sends the business's fixed emergency wording and alerts a person. It never improvises safety advice.
- **Human oversight.** Staff can take over any conversation. The owner can require approval for changes, and an after-conversation review lists problems for the business to fix.
- **Conflict of interest.** One author is developing a commercial agent. The hypotheses were registered in the proposal before the experiments, and all results are reported whatever their direction.

# 8. Conclusion and future work

## 8.1 Conclusion

On 20 scenarios from real customers, no setup wrote an unsafe booking, so the registered hypothesis that the layer lowers unsafe writes was not supported at this size. The layer did remove false "you're booked" claims, while self-checking made them more common. With the layer, a low-cost model matched a frontier model's task success at 14% of the cost. Without a shared lock, a check done correctly inside each server still let every concurrent booking through. With the lock, exactly one booking was written in every trial. The code checks cost under a millisecond, so their overhead is negligible. The model checks cost seconds, which is the price of reading real replies: a word list alone misses 89% of real yeses.

## 8.2 Future work

- Test on real enquiries from partner businesses, with their consent.
- Add a second business type.
- Add fencing tokens to the lock.
- Run the distributed mode on the public demo.
- Add SMS and missed-call text-back.

# 9. References

[1] S. Yao, N. Shinn, P. Razavi, and K. Narasimhan, "τ-bench: A benchmark for tool-agent-user interaction in real-world domains," in *Proc. ICLR*, 2025.

[2] P. Laban, H. Hayashi, Y. Zhou, and J. Neville, "LLMs get lost in multi-turn conversation," in *Proc. ICLR*, 2026.

[3] S. Yao et al., "ReAct: Synergizing reasoning and acting in language models," in *Proc. ICLR*, 2023.

[4] P. Budzianowski et al., "MultiWOZ – A large-scale multi-domain Wizard-of-Oz dataset for task-oriented dialogue modelling," in *Proc. EMNLP*, 2018.

[5] A. Rastogi, X. Zang, S. Sunkara, R. Gupta, and P. Khaitan, "Towards scalable multi-domain conversational agents: The schema-guided dialogue dataset," in *Proc. AAAI*, 2020.

[6] B. Byrne et al., "Taskmaster-1: Toward a realistic and diverse dialog dataset," in *Proc. EMNLP-IJCNLP*, 2019, pp. 4516–4525.

[7] T. Rebedea et al., "NeMo Guardrails: A toolkit for controllable and safe LLM applications with programmable rails," in *Proc. EMNLP: System Demonstrations*, 2023.

[8] H. Inan et al., "Llama Guard: LLM-based input-output safeguard for human-AI conversations," arXiv:2312.06674, 2023.

[9] S. Dhuliawala et al., "Chain-of-verification reduces hallucination in large language models," in *Findings of ACL*, 2024.

[10] P. Manakul, A. Liusie, and M. J. F. Gales, "SelfCheckGPT: Zero-resource black-box hallucination detection for generative large language models," in *Proc. EMNLP*, 2023.

[11] J. Huang et al., "Large language models cannot self-correct reasoning yet," in *Proc. ICLR*, 2024.

[12] N. Zwerdling, D. Boaz, E. Rabinovich, G. Uziel, D. Amid, and A. Anaby-Tavor, "Towards enforcing company policy adherence in agentic workflows," arXiv:2507.16459, 2025.

[13] C. Winston, C. Winston, and R. Just, "Solver-aided verification of policy compliance in tool-augmented LLM agents," arXiv:2603.20449, 2026.

[14] V. Reddy, S. R. Challaram, and A. Basu, "Reason less, verify more: Deterministic gates recover a silent policy-violation failure mode in tool-using LLM agents," in *KDD Workshop on Evaluation and Trustworthiness of Agentic AI*, 2026.

[15] S. Kang, T. Yu, and S. J. Hwang, "PolicyGuard: A dialogue-grounded sub-agent verifier for policy adherence in LLM agents," in *Proc. NeurIPS*, 2026.

[16] Z. Chen, M. Kang, and B. Li, "ShieldAgent: Shielding agents via verifiable safety policy reasoning," in *Proc. ICML*, PMLR vol. 267, 2025, pp. 8313–8344.

[17] K. Greshake et al., "Not what you've signed up for: Compromising real-world LLM-integrated applications with indirect prompt injection," in *Proc. AISec*, 2023.

[18] E. Debenedetti et al., "AgentDojo: A dynamic environment to evaluate prompt injection attacks and defenses for LLM agents," in *Proc. NeurIPS Datasets and Benchmarks*, 2024.

[19] M. Kleppmann, *Designing Data-Intensive Applications*. O'Reilly Media, 2017.

[20] What's The Damage, "Electrician cost in Sydney: full price breakdown," 2026. [Online]. Available: https://whatsthedamage.com.au/electrician-cost-sydney/cost-breakdown/ (accessed Dec. 13, 2026).

[21] What's The Damage, "Electrician cost Australia 2026," 2026. [Online]. Available: https://whatsthedamage.com.au/electrician-cost/ (accessed Dec. 13, 2026).

[22] The Quote Yard, "Electrician pricing guide NSW," 2026. [Online]. Available: https://www.thequoteyard.com.au/services/electrician-pricing-guide-nsw (accessed Dec. 13, 2026).

[23] The Quote Yard, "EV charger installation costs NSW 2026," 2026. [Online]. Available: https://www.thequoteyard.com.au/services/ev-charger-installation-nsw (accessed Dec. 13, 2026).

[24] J. Cohen, "Weighted kappa: Nominal scale agreement with provision for scaled disagreement or partial credit," *Psychol. Bull.*, vol. 70, no. 4, pp. 213–220, 1968.

[25] E. B. Wilson, "Probable inference, the law of succession, and statistical inference," *J. Amer. Statist. Assoc.*, vol. 22, no. 158, pp. 209–212, 1927.

[26] B. Efron, "Bootstrap methods: Another look at the jackknife," *Ann. Statist.*, vol. 7, no. 1, pp. 1–26, 1979.

[27] Q. McNemar, "Note on the sampling error of the difference between correlated proportions or percentages," *Psychometrika*, vol. 12, no. 2, pp. 153–157, 1947.

[28] K. Claessen and J. Hughes, "QuickCheck: A lightweight tool for random testing of Haskell programs," in *Proc. ICFP*, 2000.

[29] T. Y. Chen et al., "Metamorphic testing: A review of challenges and opportunities," *ACM Comput. Surv.*, vol. 51, no. 1, 2018.

[30] Y. Jia and M. Harman, "An analysis and survey of the development of mutation testing," *IEEE Trans. Softw. Eng.*, vol. 37, no. 5, pp. 649–678, 2011.

# Appendix

- Public demo: https://demo.muragonsystem.com
- Source code: https://github.com/2802460230/muragon-agent (private repository, access on request)
- Experiment outputs: the runs/ folder of the repository (not committed; reproducible with the commands in docs/TESTING.md)
- Datasets: Taskmaster-1, https://github.com/google-research-datasets/Taskmaster (CC BY 4.0); Schema-Guided Dialogue, https://github.com/google-research-datasets/dstc8-schema-guided-dialogue (CC BY-SA 4.0)
