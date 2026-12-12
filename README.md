# Muragon agent (demo: Kestrel Lane Electrical, fictional)

A general enquiry-handling assistant. The engine knows no industry: a business's data comes in through a connector, industry rules come from a domain pack, and real past conversations come in through the import folder.

## Run it on your computer

Needs Node 22 or newer (`node -v` to check).

```
npm install
cp .env.example .env        # Windows PowerShell: copy .env.example .env
```

Open `.env` and put your Groq key after `GROQ_API_KEY=`. Never commit `.env` or paste the key anywhere.

| Command | What it does | Needs the key |
|---|---|---|
| `npm test` | All offline checks (data, tools, gate, checker, harness) | No |
| `npm run demo` (or `npm run dev`) | Demo page at http://localhost:3000, staff inbox at /staff, owner settings at /owner. Memory is saved in `data/kestrel-lane.db`; delete that file to start fresh. Set `ASK_TIMEOUT_MINUTES=2` in `.env` to shorten the wait for staff answers. | Yes |
| `npm run chat` | Chat with the assistant as a customer (`npm run chat -- --sms` for text style) | Yes |
| `npm run live -- --cases E01,E09,E12 --runs 1` | Quick live test of a few conversations | Yes |
| `npm run live` | Full live test: every conversation x 3 runs, plus replays | Yes |
| `npm run live -- --compare-guardrails` | Every conversation with guardrails on and off, compared side by side (development only) | Yes |
| `npm run live:checker` | Runs the claim checker on replies it has judged before: correct ones must pass, wrong ones must stay blocked | Yes |
| `npm run live -- --no-grade` | Live test without the grader (each conversation is otherwise scored 1 to 5 on outcomes; 4 or more passes) | Yes |
| `npm run measure` | Token size of the prompt and tools; add `-- runs/demo` for real cost per conversation from saved logs | No |
| `npm run review` | Regenerate REVIEW.md from the data and tests | No |
| `npm run import` | Import real conversations from `fixtures/kestrel-lane/conversations-inbox/` | No |

Live runs write `runs/<time>/report.md` (pass or fail, every failure, every transcript, cost) plus a trace file per conversation.

In chat, these commands simulate events: `/missed 0491570313`, `/lead Sam Rivera|0491570157|Dulwich Hill|2203|Need 3 power points`, `/followup job-q1`, `/take 2026-12-16T07:00 staff-mia`, `/quit`.

The clock is fixed at Monday 14 December 2026, 9am Sydney time, so the fake schedule always looks the same.

## Distributed mode (3 replicas + load balancer + Redis)

Needs Docker Desktop. `npm run cluster` starts nginx on http://localhost:8080 in front of 3 replicas that share
conversations, the schedule and a distributed booking lock through Redis. `npm run cluster:mock` does the same with a
free fake AI model. Demos (double-booking race, killing a replica, 1 vs 3 replica benchmark) and how it works are in
[DISTRIBUTED.md](DISTRIBUTED.md).

## Layout

- `src/contracts` standard data types, tools, trace format, test format
- `src/domain` prices, visit windows, hazard detection, templates, conversation import
- `src/engine` session, confirmation gate, approvals, tools, model loop, prompt, reply checker, booking audit
- `src/memory` what the assistant remembers: customers, learned answers, conversation summaries, staff inbox, owner settings
- `web/` customer demo page, staff inbox (questions, approvals with "Always do this", tasks), owner settings (quick setup, rules by situation, instructions, custom actions, history with undo, and a chat to change settings in plain English)
- `src/engine/config.ts` what the owner has set: action types, situations (notice period, amount, new customer, after hours), trust; `src/engine/owner-chat.ts` turns the owner's words into previewed setting changes
- `src/connectors` connectors to business systems (demo: files shaped like ServiceM8)
- `src/harness` runs and scores test conversations
- `packs/` industry rules (job types, what to ask, hazards, lines that never move)
- `fixtures/kestrel-lane/business.json` the business handbook: everything about one company in one file (who they are, hours, visits, area, fees, services and prices, policies, messages). It's checked when it loads, and any mistake is reported in plain words before a customer ever sees it. A new business is a new copy of this file.
- `fixtures/kestrel-lane/servicem8/` the business's live data (jobs, schedule, staff, quotes), which a real deployment reads from ServiceM8 instead
- `tests/` checks and test conversations; `tests/regressions.test.ts` holds one test per mistake found in a live run, so fixed mistakes stay fixed
- `docs/gate-rules.md` the rules the engine enforces in code
- `archive/venue-v1` the earlier venue version
