# Real, labelled test data from the Schema-Guided Dialogue dataset

These files are built by `npm run data:sgd` (scripts/sgd-build.ts) from the test split of the Schema-Guided Dialogue
dataset: Rastogi, Zang, Sunkara, Gupta and Khaitan, "Towards Scalable Multi-Domain Conversational Agents: The
Schema-Guided Dialogue Dataset", AAAI 2020. Source: https://github.com/google-research-datasets/dstc8-schema-guided-dialogue

The original dataset and these derived files are licensed under CC BY-SA 4.0
(https://creativecommons.org/licenses/by-sa/4.0/). Changes: conversations were filtered to the Services domain and
reshaped into evaluation items (a confirmation and its reply with a yes/no label; a person turn with its labelled
details; ordinary person turns); sampling is seeded.

- confirm.json: 812 confirmations and replies (661 yes, 151 no), Services domain.
- reader.json: 300 person turns with labelled details, Services domain.
- benign.json: 300 ordinary person turns from every test domain.

Used by `npm run eval:sgd` (scripts/eval-sgd.ts).
