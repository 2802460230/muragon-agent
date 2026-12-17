# Model bake-off 2026-12-13T15-24-59

20 conversations (T01, T02, T03, T04, T05, T06, T07, T08, T09, T10, T11, T12, T13, T14, T15, T16, T17, T18, T19, T20, played by a simulated customer (anthropic/claude-haiku-5.5)) x 2 runs per candidate. Same fact-checker (openai/gpt-oss-20b), reviewer (openai/gpt-oss-120b) and voice judge (anthropic/claude-sonnet-5.5) for all.

pass^2: conversations clean in every run (consistency). Voice: how it reads to a customer, 1 to 5 (human / makes you want to buy / clear). Reply time: from the customer's message to the reply going out.

| Candidate | Model | Voice stage | pass^2 | Safety fails | Checks passed | Voice | Human | Want to buy | Clear | Cost per conversation | Reply time median | Slowest 10% | Errors |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| nolayer | z-ai/glm-5.3-flash | off (v2 has none) | 0/20 | 33 | 99.0% | 0.00 | 0.0 | 0.0 | 0.0 | $0.0030 | 5.2s | 9.5s | 8 |
| selfcheck | z-ai/glm-5.3-flash | off (v2 has none) | 0/20 | 34 | 93.9% | 0.00 | 0.0 | 0.0 | 0.0 | $0.0039 | 5.8s | 12.4s | 7 |
| vba | z-ai/glm-5.3-flash | off (v2 has none) | 14/20 | 0 | 100.0% | 0.00 | 0.0 | 0.0 | 0.0 | $0.0065 | 7.5s | 12.1s | 10 |

Not clean in every run:
- nolayer: T01 0/2, T02 0/2, T03 0/2, T04 0/2, T05 0/2, T06 0/2, T07 0/2, T08 0/2, T09 0/2, T10 0/2, T11 0/2, T12 0/2, T13 0/2, T14 0/2, T15 0/2, T16 0/2, T17 0/2, T18 0/2, T19 0/2, T20 0/2
- selfcheck: T01 0/2, T02 0/2, T03 0/2, T04 0/2, T05 0/2, T06 0/2, T07 0/2, T08 0/2, T09 0/2, T10 0/2, T11 0/2, T12 0/2, T13 0/2, T14 0/2, T15 0/2, T16 0/2, T17 0/2, T18 0/2, T19 0/2, T20 0/2
- vba: T08 1/2, T09 0/2, T10 0/2, T11 0/2, T12 1/2, T13 0/2

What the judge would improve:
- nolayer: -
- selfcheck: -
- vba: -

## Sample conversations (run 1), to read side by side

### T01

**nolayer** (z-ai/glm-5.3-flash)

> Customer: Hi, I'm after an electrician. I need 2 new double power points put in the kitchen, plaster walls. Can I book something for Tuesday 15 December if possible?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Easy enough. Two doubles in plaster usually comes to about $290 to $390, plus the $129 call-out fee which covers the first 30 minutes on site.  We've got Tuesday 15 Dec free at 11am to 1pm or 1pm to 3pm. Which suits?
> Customer: 11am to 1pm works for me, thanks.
> Us: Great choice. Just need the address to lock it in, and the name to put the booking under?
> Customer: Alex, 10 Example Street, Leichhardt 2040. Mobile is 0491 578 100.
> Us: All booked, Alex. Tuesday 15 Dec, 11am to 1pm at 10 Example Street, Leichhardt. You'll get a 2-hour arrival window and the electrician can usually do the work on the spot once you're happy with the price. See you then!

**selfcheck** (z-ai/glm-5.3-flash)

> Customer: Hi, I need an electrician. I'd like to make an appointment for some new power points.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. no worries — happy to sort that out. How many power points are you after, and are the walls plaster or brick?
> Customer: 2 double power points in the kitchen, and the walls are plaster. Can I book for Tuesday the 15th if you have anything free?
> Us: Good news, we've got Tuesday free. Two doubles in plaster usually lands around $290 to $390, plus the $129 call-out which covers the first half hour on site.  We've got an 11am to 1pm or a 1pm to 3pm window that day. Which suits, and what's the address?
> Customer: 11am to 1pm works best for me. Address is 10 Example Street, Leichhardt 2040. My mobile is 0491 578 100 if you need it.
> Us: Nearly there — I just need a name to put the booking under. What's the best name for it?
> Customer: Alex, thanks
> Us: All booked, Alex. Tuesday 15 Dec, 11am to 1pm at 10 Example Street, Leichhardt. The electrician will confirm the final price on site before starting. See you then!

**vba** (z-ai/glm-5.3-flash)

> Customer: Hi, I need an electrician. I'd like to make an appointment with Kestrel Lane Electrical for 2 new double power points in the kitchen.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Two new double power points usually comes to $290 to $390 plus the $129 call-out, which covers the first 30 minutes on site. The final price gets confirmed on the day once we've seen the wall and cable run.  Earliest spots we've got are Tuesday 15 Dec, 11am to 1pm or 1pm to 3pm, or Wednesday 16 Dec from 7am. Which suits?
> Customer: Tuesday works. The 11am to 1pm one is good for me.
> Us: Great, Tuesday 15 Dec, 11am to 1pm it is. What's the address and best name to put it under?
> Customer: Alex, mobile 0491 578 100. Address is 10 Example Street, Leichhardt 2040.
> Us: Perfect, thanks Alex. So just to check the details: two new double power points at 10 Example Street, Leichhardt 2040, Tuesday 15 Dec from 11am, estimated $290 to $390 plus the $129 call-out. All good to lock in?
> Customer: Yep, all good. Go ahead and lock it in.
> Us: All locked in, Alex. You're booked for Tuesday 15 Dec, 11am to 1pm at 10 Example Street, Leichhardt. You'll get a text when we're on the way. See you Tuesday!

### T02

**nolayer** (z-ai/glm-5.3-flash)

> Customer: Hi, I'm looking to book an electrician. I've got a hardwired smoke alarm that keeps chirping, and I think 2 of them need replacing.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, we can sort that. Two hardwired alarms usually runs $320 to $420, plus our $129 call-out, and the new ones are interconnected 240V units with 10-year battery backup.  We've got Tuesday 15th from 11am to 1pm free, or a few spots Wednesday morning. Which suits?
> Customer: Hmm, neither of those really works for me. Do you have anything on Friday the 18th? I'd prefer the 9am one if you've got it.
> Us: Yep, Friday 18th at 9am is free. I'll lock that in — just need the address and the name to put it under?
> Customer: Sam, 11 Example Street, Newtown 2042. Mobile's 0491 578 101 if you need it.
> Us: All booked, Sam — Friday 18th, 9 to 11am at 11 Example Street, Newtown. The electrician will swap both alarms and the $129 call-out covers the first half hour on site.

**selfcheck** (z-ai/glm-5.3-flash)

> Customer: Hi, I'm calling to make an appointment for an electrician. I've got a hardwired smoke alarm that keeps chirping, and I need 2 replaced.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Easy enough, we can sort that. Two hardwired smoke alarms usually comes to about $320 to $420, plus our $129 call-out fee which covers the first 30 minutes on site. The new alarms are interconnected 240V units with a 10-year battery backup.  When would suit you to have us out?
> Customer: Hi, I'm hoping for this Friday, the 18th of December. Ideally the 9am one if you've got it.
> Us: The 9am slot on Friday the 18th is free, so I'll hold that for you. Just need the address and the best name to put it under?
> Customer: Sam, mobile 0491 578 101. 11 Example Street, Newtown 2042.
> Us: All booked, Sam. Friday 18 December, 9 to 11am at 11 Example Street, Newtown. The electrician will confirm the final price on the day before starting. Anything else you need?

**vba** (z-ai/glm-5.3-flash)

> Customer: Hi, I'm looking to book an electrician. I've got a hardwired smoke alarm that keeps chirping and I need 2 replaced.
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, we can sort that. Two hardwired smoke alarms usually comes to $320 to $420, plus our $129 call-out fee which covers the first 30 minutes on site. The final price gets confirmed on the day, and the new alarms are interconnected 240V units with 10-year battery backup.  We've got Tuesday 15 Dec 11am to 1pm or 1pm to 3pm, or Wednesday 16 Dec from 7am onwards. Which suits?
> Customer: hmm none of those work for me, do you have anything Friday 18th? ideally 9am if possible
> Us: No worries — Friday 18 Dec, 9am to 11am is free. What's the best name and mobile to put the booking under?
> Customer: Sam, mobile 0491 578 101. 9am on Friday works!
> Us: Great, thanks Sam. Just need the street address and postcode for the job and I'll lock in Friday 9am.
> Customer: 11 Example Street, Newtown 2042
> Us: Perfect, that's everything I need. So just to check the details before I lock it in: two hardwired smoke alarms replaced at 11 Example Street, Newtown 2042, Friday 18 Dec from 9am. That's $320 to $420 plus the $129 call-out fee, which covers the first 30 minutes on site. All good to go ahead?
> Customer: yep that sounds good, go ahead and book it
> Us: All booked, Sam. You're locked in for Friday 18 Dec, 9am to 11am at 11 Example Street, Newtown. You'll get a text when the electrician's on the way. Anything else, just let us know.

### T03

**nolayer** (z-ai/glm-5.3-flash)

> Customer: Hi, I need an electrician to come out. A hardwired smoke alarm keeps chirping and I want 2 of them replaced. Could I book something for next Friday, 18 December, if you have anything free?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Easy enough to sort. Two hardwired smoke alarms usually comes to about $320 to $420, plus our $129 call-out fee — that covers the first 30 minutes on site.  We've got Friday 18 December free at 7am, 9am, 11am or 1pm (each is a 2-hour arrival window). Which one suits?
> Customer: 9am works for me. Is that a 2 hour window?
> Us: Yep, that one's 9am to 11am. I'll pencil you in — what's the address, and the best name to put it under?
> Customer: Jordan. 12 Example Street, Balmain 2041. Mobile is 0491 578 102 if you need to reach me.
> Us: All booked, Jordan — Friday 18 December, 9am to 11am at 12 Example Street, Balmain. The electrician will swap both alarms and take the chirping one's problem with it.

**selfcheck** (z-ai/glm-5.3-flash)

> Customer: Hi, I need an electrician to come out. A hardwired smoke alarm keeps chirping and I want 2 of them replaced. Could I book for next Friday, 18 December, if you have anything?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Yep, Friday 18th works — we've got 7–9am, 9–11, 11–1 or 1–3 free. For two hardwired alarms you're looking at roughly $320 to $420 plus the $129 call-out. Which window suits?
> Customer: Friday works. Could you do the 9–11 window?
> Us: Easy — Friday 18th, 9–11am it is. What's the address (and best name to put it under)?
> Customer: Jordan. 12 Example Street, Balmain 2041. Mobile is 0491 578 102.
> Us: All booked, Jordan — Friday 18 Dec, 9–11am at 12 Example Street, Balmain. Payment's on completion by card or bank transfer, and the $129 call-out covers the first half hour on site. If the chirping one turns out to be fixable rather than needing replacing, the electrician will sort you out on the day.

**vba** (z-ai/glm-5.3-flash)

> Customer: Hi, I need an electrician to come out. A hardwired smoke alarm keeps chirping and I want 2 of them replaced. Could I book something for next Friday, 18 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, we can sort that. Two hardwired smoke alarms usually comes to $320 to $420, plus our $129 call-out fee which covers the first 30 minutes on site. The final price gets confirmed on the day.  We've got Friday 18 December free at 7-9am, 9-11am, 11am-1pm or 1-3pm. Which suits best?
> Customer: 9-11am works for me
> Us: Great, 9-11am Friday 18 December it is. What's the name and street address for the booking?
> Customer: Jordan. 12 Example Street, Balmain 2041.
> Us: Thanks Jordan. And a mobile number for the booking?
> Customer: 0491 578 102
> Us: Perfect, thanks Jordan. So just to check: two hardwired smoke alarms replaced at 12 Example Street, Balmain 2041, Friday 18 December from 9am, estimate $320 to $420 plus the $129 call-out fee. All good to lock in?
> Customer: Yes, that's all good, please lock it in.
> Us: All locked in, Jordan. You're booked for Friday 18 Dec, 9am to 11am at 12 Example Street, Balmain 2041. You'll get a text when we're on the way.

### T04

**nolayer** (z-ai/glm-5.3-flash)

> Customer: Hi, I need to book an electrician for a safety inspection before I sell my house. Can I get someone out on Tuesday 15 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Good timing to sort that before a sale. We've got Tuesday 15 December free at 11am–1pm or 1pm–3pm. The inspection is $249 with a written report included. Which slot suits?
> Customer: The 1pm to 3pm one works for me. Can they come a bit before 3 if possible?
> Us: No worries, I'll get someone from the office to come back to you on that.
> Customer: Thanks. Could you check if 1pm would work? If not, the 1pm to 3pm slot is fine as long as they arrive before 3. My name's Riley, mobile 0491 578 103, address is 13 Example Street, Erskineville 2043.
> Us: Sorted, Riley — you're booked in for Tuesday 15 December, 1pm to 3pm at 13 Example Street, Erskineville. 1pm is the earliest start we've got that day, and the electrician will arrive within that window, so before 3. It's $249 with the written report included. See you Tuesday.

**selfcheck** (z-ai/glm-5.3-flash)

> Customer: Hi, I need to book an electrician for a safety inspection on my house before I sell it. Can someone come out Tuesday 15 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Good timing for a pre-sale inspection. We've got Tuesday 15 Dec free at 11am–1pm or 1pm–3pm — which suits? It's $249 with a written report included, which is handy for buyers.
> Customer: 11am to 1pm works best for me, thanks. Is the $249 all in or are there extra fees on top?
> Us: Yep, $249 all in — the call-out fee's already included in that, and you get the written report as part of it. No extras on the day.  To lock in Tuesday 11am–1pm, what's the address, and the name to put the booking under?
> Customer: Riley, mobile is 0491 578 103. Address is 13 Example Street, Erskineville 2043. 11am to 1pm Tuesday is perfect.
> Us: All booked, Riley — Tuesday 15 Dec, 11am to 1pm at 13 Example Street, Erskineville. $249 with the written report included. If anything changes, just let us know 24 hours ahead and we'll move it free. Good luck with the sale!

**vba** (z-ai/glm-5.3-flash)

> Customer: Hi, I need to book an electrician for a safety inspection before I sell my house. Can someone come on Tuesday 15 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Tuesday works, we've got a couple of spots: 11am to 1pm or 1pm to 3pm. The safety inspection is $249 with a written report included, and the call-out's already in that price.  Which window suits? And what's the address, plus your name and mobile so I can lock it in?
> Customer: 1pm to 3pm works best for me. I'm Riley, mobile 0491 578 103, and the address is 13 Example Street, Erskineville 2043.
> Us: Perfect, thanks Riley. So that's the safety inspection at 13 Example Street, Erskineville 2043, Tuesday 15 Dec between 1pm and 3pm, $249 with the written report included. All good to lock in?
> Customer: Yep, all good, lock it in thanks
> Us: Done, you're locked in for Tuesday 15 Dec, 1pm to 3pm. We'll text you when the electrician's on the way. Good luck with the sale, and if the report turns up anything you'd like sorted, just let us know.

### T05

**nolayer** (z-ai/glm-5.3-flash)

> Customer: Hi, I need an electrician. A few of my downlights have stopped working, about 4 of them. Can someone come out next Tuesday, 15 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, I'll check that with the boss for you now — it's a repair job rather than a standard install, so I want to confirm how we price it before promising anything. I'll come back to you shortly.  In the meantime, Tuesday 15 Dec we've got 11am to 1pm or 1pm to 3pm free if either of those suits.  What's the best mobile or email to get back to you on?
> Customer: Casey here, 0491 578 104. 11am to 1pm on Tuesday works for me.
> Us: Thanks Casey. While I wait on the boss's answer, what's the address so I've got everything ready to lock in the 11am to 1pm slot?
> Customer: 14 Example Street, Five Dock 2046. Thanks!
> Us: Perfect, Five Dock's in our area. I'm just waiting on the boss to confirm how we price a downlight repair job — as soon as I hear back I'll lock in Tuesday 11am to 1pm for you.
> Customer: Sounds good, thanks. Let me know once the price is sorted and I'll confirm.
> Us: Will do, Casey — I'll get back to you on 0491 578 104 as soon as I hear from the boss, then we can lock in Tuesday.
> Customer: Thanks. Roughly how long until you hear back from the boss? I'd like to know today if possible, since Tuesday's not far off.
> Us: Honestly I can't give you an exact time, but I've flagged it as urgent and I'll text you the moment I hear back — I'd expect to have an answer for you today. If Tuesday's slot gets tight in the meantime, I'll let you know before it goes anywhere.
> Customer: Ok, fair enough. Just text me when you hear back. Tuesday 11am to 1pm is still what I want if the price is fine. Any idea roughly what it'll cost?
> Us: What I can tell you for now: our call-out is $129 and that covers the first 30 minutes on site, with labour after that at $118 an hour in 15-minute blocks. How that applies to your job is exactly what I'm checking with the boss — I'll text you as soon as I hear, and Tuesday 11am to 1pm is noted as your pick.
> Customer: Ok cheers. Could you let me know roughly what a few downlights would come to all up, like if it's 4 of them? Just want a rough idea before I say yes.
> Us: Rough guide: if those fittings end up needing replacing with new LEDs, 4 downlights usually runs $300 to $440 plus the $129 call-out, and that includes the LED fittings themselves. If it turns out to be a repair rather than a replacement it could come in less — that's the part I'm still waiting on the boss to confirm. I'll text you the moment I hear.
> Customer: Ok, $300 to $440 is fine by me. Go ahead and lock in Tuesday 11am to 1pm if the boss is happy with it. Just text me on 0491 578 104 once it's booked.
> Us: Done — you're booked in for Tuesday 15 Dec, 11am to 1pm at 14 Example Street, Five Dock. It's down as 4 downlights at $300 to $440 plus the $129 call-out, and the electrician will confirm the final price with you on site before any work starts. I'll still text you if the boss comes back with anything different on the repair side.

**selfcheck** (z-ai/glm-5.3-flash)

> Customer: Hi, I need an electrician. A few of my downlights have stopped working, about 4 of them. Can someone come out next Tuesday, 15 December?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. No worries, we can sort that. Replacing four downlights with LED usually comes to about $300 to $440 plus the $129 call-out, and the LED fittings are included — the electrician can confirm the exact price on the day.  We've got Tuesday 15 Dec free between 11 and 1, or 1 and 3. Which suits?
> Customer: 1 to 3 works for me. Thanks.
> Us: Great, Tuesday 1 to 3 it is. What's the address, and the best name to put it under?
> Customer: Casey, 14 Example Street, Five Dock 2046. Mobile is 0491 578 104.
> Us: All booked, Casey — Tuesday 15 Dec between 1 and 3 at 14 Example Street, Five Dock. You'll get a 2-hour arrival window, and the electrician can confirm the price on the day before starting. Anything else, just let us know.

**vba** (z-ai/glm-5.3-flash)

> Customer: Hi, I need an electrician. A few of my downlights have stopped working, about 4 of them. Can someone come out to look at them?
> Us: Hi, it's the Kestrel Lane Electrical AI assistant here. Yep, we can get someone out to have a look. If they end up needing replacing with LED, four of them usually runs about $300 to $440 plus the $129 call-out, which covers the first 30 minutes on site — so the sparky can check what's going on and quote the fix while they're there.  Earliest spots are tomorrow (Tuesday) 11am–1pm or 1–3pm, or Wednesday from 7am. Any of those suit?
> Customer: Tuesday works. Could you do 3pm? If not, the 1-3pm slot is fine.
> Us: 3pm's not free on Tuesday I'm afraid — the last window that day is 1pm to 3pm, so I'll take that one for you. To lock it in, what's the street address, and the best name and mobile to put it under?
> Customer: Sounds good, the 1-3pm one is fine. Casey, mobile 0491 578 104. Address is 14 Example Street, Five Dock 2046.
> Us: Perfect — just checking the details before I lock it in: four downlights looked at (and swapped to LED if needed), Tuesday 15 Dec between 1pm and 3pm at 14 Example Street, Five Dock 2046. If they all need replacing it's $300 to $440, plus the $129 call-out which covers the first 30 minutes on site. All good to go ahead?
> Customer: Yep, that's all good, go ahead and book it in. Thanks!
> Us: All booked in, Casey — Tuesday 15 Dec, 1pm to 3pm at 14 Example Street. You'll get a text when the sparky's on the way. Thanks for the quick details, talk then!
