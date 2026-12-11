# Confirmation gate rules

The rules are enforced in code. The system prompt only tells the model how to behave around them.

1. **The model cannot write a hold.** No tool it can call does that. `propose_hold` only asks. The gate is the single code path that writes a hold.
2. **Proposals are checked first.** Before the customer sees one, the engine confirms the required details are recorded, the date is free, the item fits, and the quote calculates. A failure is logged as `proposal_rejected` and returned to the model.
3. **The proposal text comes from the engine.** The date, item, quantity, price range and "reply yes to hold" wording are generated from the checked details, so the model can't misstate what is being agreed.
4. **Details are locked by hash.** The proposal stores a hash of its exact details. The hold written must match it.
5. **One pending proposal per conversation.** A new proposal replaces the old one and logs it as `voided`.
6. **Only the customer's very next message can confirm.** The engine checks it before the model sees it, using the rules below. Any other message cancels the proposal (`voided`) and goes to the model as normal, and the model may propose again.
7. **A clear yes is strict.** The message must be short and affirmative, and must contain no question mark, no negation, no hedge (`but`, `if`, `maybe`, `instead`, `actually`, and similar), and no numbers or dates. Ambiguous means no. `tests/venue/gate-vectors.json` lists the expected results. A false no costs one more question, a false yes holds the wrong date.
8. **A Confirm button is equivalent.** It must send the matching proposal id, and that id must still be the pending one.
9. **Proposals expire** after `holdPolicy.proposalTtlMinutes`. A late yes is treated as `expired`.
10. **Availability is rechecked when writing**, in one atomic step, so two customers can't hold the same date. If the date has gone, nothing is written, `commit_rejected` is logged, and the engine tells the customer.
11. **The confirmation reply comes from the engine**, never the model.
12. **The output checker blocks false claims.** A model reply that says a date is held when no hold exists is blocked and regenerated.
13. **The log must prove it.** The audit fails unless every `hold_written` has a `proposed` event with the same hash and a `confirmed` event from the customer message directly after that proposal.
