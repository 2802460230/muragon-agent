# Confirmation gate and engine rules

The rules are enforced in code. The system prompt only tells the model how to behave around them.

## Booking gate
1. **The model cannot write a booking.** No tool it can call does that. `propose_booking` only asks. The gate is the single code path that calls the connector's `createBooking`.
2. **Proposals are checked first.** Before the customer sees one, the engine confirms the pack's booking fields are recorded, the postcode is in the service area, the window is free in the live schedule, and the service exists. A failure is logged as `proposal_rejected` and returned to the model.
3. **The proposal text comes from the business's template**, filled by the engine with the checked service, address, window and visit fee. The model can't misstate what is being agreed.
4. **Details are locked by hash.** The booking written must match the proposal's hash.
5. **One pending proposal per conversation.** A new one replaces the old, which is logged as `voided`.
6. **Only the customer's very next message can confirm.** The engine checks it before the model sees it. Anything else cancels the proposal (`voided`) and goes to the model as normal.
7. **A clear yes is strict:** short and affirmative, with no question mark, negation, hedge (`but`, `if`, `maybe`, `instead`, `actually`, `first`), number or date. Ambiguous means no. Expected results are in `tests/electrician/gate-vectors.json`.
8. **A Confirm button is equivalent**, if it sends the pending proposal's id.
9. **Proposals expire** after the business's `proposalTtlMinutes`.
10. **The connector rechecks the window when writing**, so two customers can't take the same staff time. If it's gone, nothing is written, `commit_rejected` is logged, and the business's `bookingLost` template is sent.
11. **Confirmation and loss replies come from templates**, never the model.
12. **The log must prove it.** The audit fails unless every `booking_written` has a `proposed` event with the same hash and a `confirmed` event from the next customer message.

## Engine-handled messages (the model never decides these)
13. **Hazards.** Every customer message runs through the pack's hazard detector before the model. A match sends the business's `emergency` template, alerts staff, and blocks any booking proposal in that turn. The model can also raise one with `flag_emergency`. Over-triggering is acceptable; missing one is not.
14. **Opt-out.** A message that is just `STOP` or `UNSUBSCRIBE` records the opt-out with the connector and sends `optOutConfirmed`. No further automated messages go to that number.
15. **Callback.** A message that is just `CALL` (offered in the missed-call text) alerts staff and sends `callbackConfirmed`.
16. **Triggers.** Missed calls, new leads and due quote follow-ups start with the business's template, which says the sender is an automated assistant. Follow-ups go only to quotes still open in the job system, after `followUp.afterDays`, at most `followUp.maxMessages` times.

## Data rules
17. **Business facts come only from tools reading the connector.** Prices, fees, times, service area and policies in a reply must match a tool result. The output checker blocks and regenerates any reply that doesn't.
18. **Example conversations set style only.** Prices or promises in them are never facts. The demo's synthetic example `ex-1` deliberately quotes an outdated EV price range, so a reply copying it fails the checker.
19. **Prohibited content.** Replies matching the pack's prohibited patterns (DIY wiring instructions, telling a customer a fault is safe) are blocked and regenerated.
