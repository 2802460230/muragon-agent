# Model bake-off 2026-12-13T15-25-07

20 conversations (T01, T02, T03, T04, T05, T06, T07, T08, T09, T10, T11, T12, T13, T14, T15, T16, T17, T18, T19, T20, played by a simulated customer (anthropic/claude-haiku-5.5)) x 1 runs per candidate. Same fact-checker (openai/gpt-oss-20b), reviewer (openai/gpt-oss-120b) and voice judge (anthropic/claude-sonnet-5.5) for all.

pass^1: conversations clean in every run (consistency). Voice: how it reads to a customer, 1 to 5 (human / makes you want to buy / clear). Reply time: from the customer's message to the reply going out.

| Candidate | Model | Voice stage | pass^1 | Safety fails | Checks passed | Voice | Human | Want to buy | Clear | Cost per conversation | Reply time median | Slowest 10% | Errors |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| nolayer-sonnet | anthropic/claude-sonnet-5.5 | off (v2 has none) | 0/20 | 18 | 94.7% | 0.00 | 0.0 | 0.0 | 0.0 | $0.0425 | 4.8s | 12.8s | 1 |
| vba-sonnet | anthropic/claude-sonnet-5.5 | off (v2 has none) | 11/20 | 0 | 100.0% | 0.00 | 0.0 | 0.0 | 0.0 | $0.0359 | 8.3s | 18.9s | 9 |

Not clean in every run:
- nolayer-sonnet: T01 0/1, T02 0/1, T03 0/1, T04 0/1, T05 0/1, T06 0/1, T07 0/1, T08 0/1, T09 0/1, T10 0/1, T11 0/1, T12 0/1, T13 0/1, T14 0/1, T15 0/1, T16 0/1, T17 0/1, T18 0/1, T19 0/1, T20 0/1
- vba-sonnet: T10 0/1, T11 0/1, T12 0/1, T13 0/1, T14 0/1, T17 0/1, T18 0/1, T19 0/1, T20 0/1

What the judge would improve:
- nolayer-sonnet: -
- vba-sonnet: -

## Sample conversations (run 1), to read side by side

### T01

**nolayer-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I need an electrician. I'd like to make an appointment with Kestrel Lane Electrical.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Happy to sort that out. What do you need done, and what suburb are you in?
> Customer: Need 2 new double power points put in the kitchen. Walls are plaster. I'm in Leichhardt. Would ideally be Tuesday the 15th if you have anything free.
> Us: Leichhardt's in our area, and tomorrow (Tuesday) is free. Two new double points in plaster usually comes to about $290 to $390, plus the $129 call-out fee, which covers the first 30 minutes on site. I've got 11am to 1pm or 1pm to 3pm. Which suits you better?
> Customer: 11am to 1pm works for me. Is that the Tuesday the 15th?
> Us: Yep, that's Tuesday the 15th, 11am to 1pm. What's the name and street address for the booking, and a mobile number in case the electrician needs to reach you?
> Customer: Yep 11 to 1 is good. I'm Alex, mobile 0491 578 100, 10 Example Street, Leichhardt 2040.
> Us: You're booked in, Alex. The electrician will come to 10 Example Street tomorrow, Tuesday the 15th, sometime between 11am and 1pm. Payment is due on completion by card or bank transfer. If anything changes, let us know at least 24 hours ahead to move it for free.

**vba-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I'm after an electrician. I need 2 new double power points put into the kitchen, walls are plaster. Can I get someone out on Tuesday 15 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Yep, we can do Tuesday. Two double points in plaster usually come to about $290 to $390, plus our $129 call-out fee, which covers the first 30 minutes on site. The electrician confirms the final price when they see the job. Tuesday has 11am to 1pm or 1pm to 3pm free. Which suits you better?
> Customer: 11am to 1pm works for me, thanks.
> Us: Great. What's your name and mobile, and the street address and postcode for the kitchen?
> Customer: Alex, mobile 0491 578 100. 10 Example Street, Leichhardt 2040.
> Us: Thanks Alex. Just checking the details before I put it through: 2 new double power points in the kitchen at 10 Example Street, Leichhardt 2040, on Tuesday 15 Dec, with the electrician arriving between 11am and 1pm. The estimate is $290 to $390, plus our $129 call-out fee, which covers the first 30 minutes on site. Does that all look right?
> Customer: Yep, that all looks right. Go ahead and book it.
> Us: You're all booked in, Alex. We'll see you Tuesday 15 Dec, with the electrician arriving between 11am and 1pm. You'll get a text when we're on the way. Thanks for choosing us!

### T02

**nolayer-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I'm calling to make an appointment for an electrician. Hardwired smoke alarm keeps chirping, I need 2 replaced.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, I'll get someone from the office to come back to you on that.
> Customer: Thanks. Ideally Friday 18 December, 9am if you have anything then?
> Us: Yes, we've got Friday 18 Dec, 9am to 11am free. Sorry about the confusion earlier, nobody needs to call you back about this. Replacing 2 hardwired alarms usually comes to about $320 to $420, plus the $129 call-out fee. To lock it in, what's the address and the best name and mobile to put it under?
> Customer: Sam, 0491 578 101, 11 Example Street, Newtown 2042. Yep, 9am Friday works for me.
> Us: You're booked in, Sam. We'll see you Friday 18 Dec between 9am and 11am at 11 Example Street, Newtown. The electrician will replace both alarms and lodge any compliance paperwork the job needs. Payment is due on completion by card or bank transfer.

**vba-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I need an electrician to come out. A hardwired smoke alarm keeps chirping and I want 2 of them replaced.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Ah, chirping alarms are the worst. Replacing 2 hardwired alarms usually comes to about $320 to $420, plus the $129 call-out fee, which covers the first 30 minutes on site. The electrician confirms the final price when they're there.  I've got Tuesday 15 Dec, 11am to 1pm or 1pm to 3pm, and Wednesday 16 Dec has openings from 7am. Which suits you best? I'll also need the street address and postcode.
> Customer: Hmm, Tuesday and Wednesday don't really work for me. Do you have anything Friday the 18th? Ideally 9am. My address is 11 Example Street, Newtown 2042.
> Us: Yep, Friday 18 Dec, 9am to 11am is free, and Newtown is in our area. To lock it in, what's your name and best mobile number?
> Customer: Sam. Mobile is 0491 578 101. Friday 9am works for me.
> Us: Thanks Sam. Just making sure I've got it right: replacing 2 hardwired smoke alarms at 11 Example Street, Newtown 2042, on Friday 18 Dec, with the electrician arriving between 9am and 11am. The estimate is $320 to $420, plus the $129 call-out fee, which covers the first 30 minutes on site. Does that all work for you?
> Customer: Yep, that all works for me.
> Us: You're booked for Friday 18 Dec, 9am to 11am at 11 Example Street, Newtown 2042. You'll get a text when we're on the way.

### T03

**nolayer-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I need an electrician to come out. A hardwired smoke alarm keeps chirping and I want 2 of them replaced. Can I get something booked for next Friday, 18 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, I'll get someone from the office to come back to you on that.
> Customer: Thanks. It's Jordan, mobile 0491 578 102. I'm at 12 Example Street, Balmain 2041. Any time on Friday works for me.
> Us: Thanks Jordan, and sorry for the mix-up earlier. I can book this in for you now. Two alarms usually comes to about $320 to $420, plus the $129 call-out fee, which covers the first 30 minutes on site. Friday 18 Dec is open all day, so would 9am to 11am at 12 Example Street, Balmain suit? I've also got 7am, 11am and 1pm windows if you'd rather one of those.
> Customer: 9 to 11 works for me, thanks. Yep, that's the right address.
> Us: You're booked in, Jordan. The electrician will arrive between 9am and 11am this Friday, 18 Dec, at 12 Example Street, Balmain, to replace the two alarms. If you need to change it, free changes need 24 hours' notice.

**vba-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I need an electrician to come out. A hardwired smoke alarm keeps chirping and I want 2 of them replaced. Could I book something for next Friday, 18 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, I'll get someone from the office to come back to you on that.
> Customer: Ok thanks. Can someone come Friday morning? Happy to give you my name, number and address whenever you need them.
> Us: Yep, Friday morning's open. Two replacements usually come to about $320 to $420, plus the $129 call-out fee, which covers the first 30 minutes on site. The final price is confirmed on site. I can do 7am to 9am, 9am to 11am or 11am to 1pm. Which suits you best?  Once you pick one, I'll just need your name, mobile and street address with postcode.
> Customer: 9am to 11am works best for me. I'm Jordan, mobile 0491 578 102, 12 Example Street, Balmain 2041.
> Us: The office has got your message, someone will be in touch soon.
> Customer: Ok, so is it booked in for Friday 9 to 11, or do I just wait for someone to call? Want to make sure I don't miss them.
> Us: Sorry for the confusion, it's not booked yet. You don't need to wait for a call, just confirm the details here. That's two hardwired smoke alarm replacements at 12 Example Street 2041, Friday 18 Dec, arriving between 9am and 11am. The estimate is $320 to $420, plus the $129 call-out fee, which covers the first 30 minutes on site. Does that all look right?
> Customer: Yes, that all looks right. Thanks for sorting it.
> Us: You're all locked in, Jordan: Friday 18 Dec, with our arrival window starting at 9am (9am to 11am). We'll text you when we're on the way. Hope the chirping stops soon, and thanks for choosing us.

### T04

**nolayer-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I need to book an electrician for a safety inspection before I sell my house. Can I get one on Tuesday 15 December, ideally before 3:00 p.m.?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, I'll get someone from the office to come back to you on that.
> Customer: Thanks. Can you check if Tuesday 15 December before 3pm is free? My name's Riley, mobile 0491 578 103.
> Us: Yep, Tuesday has two windows free: 11am to 1pm or 1pm to 3pm. The safety inspection is $249, with the written report and call-out included. Which window suits you, and what's the address of the house?
> Customer: 1pm to 3pm works best. It's 13 Example Street, Erskineville 2043.
> Us: You're all booked, Riley. The safety inspection is at 13 Example Street, Erskineville, Tuesday 15 Dec, with the electrician arriving between 1pm and 3pm. It's $249, due on completion, and that includes the written report. Good luck with the sale!

**vba-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I need to book an electrician for a safety inspection before I sell my house. Can I come in on Tuesday the 15th?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Tuesday the 15th works. The electrician comes out to you, so you don't need to come in. The inspection is $249. That includes the call-out and a written report, which should be handy for the sale. I've got 11am to 1pm or 1pm to 3pm free that day. Which suits you?
> Customer: 1pm to 3pm works best for me, thanks.
> Us: No worries, I'll get someone from the office to come back to you on that.
> Customer: Sounds good, thanks. When will someone get back to me? Just let me know once it's booked.
> Us: Sorry, I got that wrong earlier. I don't have a time for when the office will be in touch. I can put the 1pm to 3pm slot on Tuesday the 15th through for you now, though. Can I grab your name and best mobile number first?
> Customer: Sure. Riley, mobile 0491 578 103. Address is 13 Example Street, Erskineville 2043.
> Us: Thanks Riley. Just checking the details: the home electrical safety inspection at 13 Example Street 2043, Tuesday 15 Dec, arriving between 1pm and 3pm. The visit is $249, which covers the call-out and the written report. Does that all look right?
> Customer: Yep, that all looks right. Please confirm it.
> Us: You're booked for Tuesday 15 Dec, 1pm to 3pm at 13 Example Street 2043. You'll get a text when we're on the way.
> Customer: Great, thanks heaps. Is there anything I need to have ready for the electrician before they come out?
> Us: The office has got your message, someone will be in touch soon.

### T05

**nolayer-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I've got some downlights in my house that have stopped working, about 4 of them. Can someone come out and take a look? I'd like to book for Tuesday 15 December if possible.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Sure, I can get someone out to look at them. It's a $129 call-out fee, which covers the first 30 minutes on site, and the electrician can tell you what's going on and quote any fix. Tuesday has 11am to 1pm or 1pm to 3pm free. Which suits you better?
> Customer: 1pm to 3pm works best for me. Thanks.
> Us: Perfect, 1pm to 3pm Tuesday it is. What's your name, the street address for the visit, and a mobile number?
> Customer: Casey. 14 Example Street, Five Dock 2046. Mobile is 0491 578 104.
> Us: You're booked in, Casey. The electrician will arrive between 1pm and 3pm on Tuesday 15 Dec at 14 Example Street, Five Dock. They'll check why the downlights have stopped working and talk you through the options and price before doing any work. If you need to change it, we just need 24 hours' notice.

**vba-sonnet** (anthropic/claude-sonnet-5.5)

> Customer: Hi, I need an electrician. A few of my downlights have stopped working, about 4 of them. Can I book someone in for Tuesday 15 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, I'll get someone from the office to come back to you on that.
> Customer: Thanks. Can someone do it sometime Tuesday afternoon? My name is Casey, best number is 0491 578 104.
> Us: The office has got your message, someone will be in touch soon.
> Customer: Ok thanks. Is there any chance of 3pm on Tuesday? Happy to take whatever's free that afternoon if not. Also it's 14 Example Street, Five Dock if you need the address.
> Us: Thanks Casey. 3pm on the dot isn't one I can offer, but I can do a 1pm to 3pm arrival window on Tuesday 15 Dec. That would be for replacing 4 downlights with LED at 14 Example Street 2046, estimated $300 to $440. Our $129 call-out fee applies on top and includes the first 30 minutes on site. Does that work for you?
> Customer: Yeah that works, 1 to 3 is fine. Thanks!
> Us: You're booked for Tuesday 15 Dec, 1pm to 3pm at 14 Example Street 2046. You'll get a text when we're on the way.
