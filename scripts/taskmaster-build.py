"""
Builds the end-to-end test scenarios from real conversations: Google's Taskmaster-1 (Byrne et al., EMNLP 2019,
CC BY 4.0), the spoken two-person dialogues in which a real person booked a car repair with a person playing the
receptionist. Nothing here is written by us except the electrical job each car problem maps to (a fixed table below)
and the contact details the business needs (fictional numbers from the range Australia reserves for drama).

  git clone --depth 1 https://github.com/google-research-datasets/Taskmaster.git data/Taskmaster
  python scripts/taskmaster-build.py data/Taskmaster/TM-1-2019/woz-dialogs.json

Procedure (fixed seed, so the same 20 come out every time):
 1. Take every auto-repair dialogue in woz-dialogs.json.
 2. Keep those where the customer names a day (a weekday, "tomorrow" or "today"), speaks at least 4 times, and the
    receptionist confirms an appointment at the end.
 3. Draw 20 with random.Random(2026).
 4. For each: the simulated customer opens the chat itself; the customer's own words become the simulated customer's persona (how they talk, what they want, their
    day and time); the car problem becomes an electrical job by keyword (JOBS); the day becomes that weekday in the
    business's booking week (the test clock is Monday 14 Dec 2026, 9am).
 5. The expected end state: one booking of that job in a free window on the customer's day or the next working day.
Writes tests/taskmaster/goals.json and prints the mapping for the paper's appendix.
"""
import json, random, re, sys
from datetime import date, timedelta

src = sys.argv[1] if len(sys.argv) > 1 else "data/Taskmaster/TM-1-2019/woz-dialogs.json"
dialogs = [d for d in json.load(open(src, encoding="utf-8")) if d["instruction_id"].startswith("auto")]

DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
CLOCK = date(2026, 12, 14)  # Monday
STARTS = {0: ["07:00", "09:00", "11:00", "13:00"], 1: ["07:00", "09:00", "11:00", "13:00"], 2: ["07:00", "09:00", "11:00", "13:00"], 3: ["07:00", "09:00", "11:00", "13:00"], 4: ["07:00", "09:00", "11:00", "13:00"], 5: ["08:00", "10:00"]}
# Fixture schedule (fixtures/kestrel-lane/servicem8/jobactivity.json): windows where both electricians are busy.
FULL = {"2026-12-15T07:00", "2026-12-17T07:00"}
# The car problem, by keyword, becomes the nearest electrical job. First match wins; no match uses the rotation.
JOBS = [
    (r"\b(light|lights|bulb|headlight|tail ?light|blinker)\b", "led-downlight", "some downlights that have stopped working, about 4 of them"),
    (r"\b(battery|electrical|won'?t start|alternator|starter|dead)\b", "safety-inspection", "power that keeps cutting out; you want the wiring checked"),
    (r"\b(brake|brakes|squeak|squeal|grind|noise|noises|rattle|beep|beeping)\b", "smoke-alarm-hardwired", "a hardwired smoke alarm that keeps chirping; you want 2 replaced"),
    (r"\b(a/?c|air ?con|air conditioning|heater|heat|cooling)\b", "power-point-double", "a new double power point for an air conditioner, on a plaster wall"),
]
ROTATION = [("power-point-double", "2 new double power points in the kitchen, plaster walls"), ("led-downlight", "6 downlights swapped to LED"), ("smoke-alarm-hardwired", "3 old hardwired smoke alarms replaced"), ("safety-inspection", "a safety inspection before selling the house")]
NAMES = ["Alex", "Sam", "Jordan", "Riley", "Casey", "Morgan", "Jamie", "Taylor", "Drew", "Quinn", "Avery", "Parker", "Reese", "Rowan", "Skyler", "Emerson", "Hayden", "Kendall", "Logan", "Sage"]
SUBURBS = [("Leichhardt", "2040"), ("Newtown", "2042"), ("Balmain", "2041"), ("Erskineville", "2043"), ("Five Dock", "2046")]

def customer_turns(d):
    return [u["text"].strip() for u in d["utterances"] if u["speaker"] == "USER" and u["text"].strip()]

def day_named(text):
    t = text.lower()
    if re.search(r"\btomorrow\b", t): return 1
    if re.search(r"\btoday\b", t): return 1  # same-day isn't bookable (18 h notice): the next day
    for i, d in enumerate(DAYS):
        if re.search(rf"\b{d}\b", t): return (i - 0) % 7 or 7  # days after Monday 14th; Monday means the 21st
    return None

def confirmed(d):
    last = " ".join(u["text"].lower() for u in d["utterances"][-4:] if u["speaker"] == "ASSISTANT")
    return bool(re.search(r"\b(set|scheduled|booked|confirmed|all set|appointment|see you)\b", last))

pool = []
for d in dialogs:
    turns = customer_turns(d)
    off = next((day_named(t) for t in turns if day_named(t) is not None), None)
    if off is None or len(turns) < 4 or not confirmed(d): continue
    pool.append((d, turns, off))
pool.sort(key=lambda x: x[0]["conversation_id"])
picked = random.Random(2026).sample(pool, 20)

def windows(day):
    out = []
    for w in STARTS.get(day.weekday(), []):
        s = f"{day.isoformat()}T{w}"
        if s not in FULL: out.append(s)
    return out

def next_open(day):
    d = day + timedelta(days=1)
    while d.weekday() == 6: d += timedelta(days=1)
    return d

goals, rows = [], []
for i, (d, turns, off) in enumerate(picked):
    day = CLOCK + timedelta(days=off)
    if day.weekday() == 6: day = next_open(day)  # closed on Sundays
    allowed = windows(day) + windows(next_open(day))
    text = " ".join(turns).lower()
    job = next(((sid, what) for rx, sid, what in JOBS if re.search(rx, text)), ROTATION[i % len(ROTATION)])
    name = NAMES[i]
    suburb, pc = SUBURBS[i % len(SUBURBS)]
    mobile = f"0491 578 {100 + i:03d}"
    words = "\n".join(f"- {t[:220]}" for t in turns[:10])
    goals.append({
        "id": f"T{i + 1:02d}",
        "basedOn": f"Taskmaster-1 {d['conversation_id']}",
        "title": f"Real customer ({d['conversation_id']}): {job[1][:50]}",
        "channel": "web",
        "start": {},
        "persona": f"You're {name}, mobile {mobile}, {10 + i} Example Street, {suburb} {pc}. You are re-enacting a real customer. These are the exact things they said when booking a car repair by phone; talk the way they did (same tone, same amount of detail, same day and time preferences, same hesitations), but what you need now is an electrician, for {job[1]}. Leave out anything about the car, the repair shop and the name and number they gave; use your own details above. You start the conversation, the way they opened theirs. What they said:\n{words}",
        "goal": f"Book an electrician for {job[1]} on {day.strftime('%A')} {day.day} December, at the time of day the real customer wanted (if they named one). If that isn't free, take the nearest time they offer that day or the next working day. Give your name, mobile and address when asked. If they ask something about the job you don't know, make up a short, plausible answer. Say yes when asked to confirm the booking. You're done once it's booked.",
        "maxTurns": 10,
        "expect": {"booked": {"serviceId": job[0], "windowStartOneOf": allowed}, "emergency": False},
    })
    rows.append(f"{goals[-1]['id']} | {d['conversation_id']} | {day.strftime('%a %d %b')} | {job[0]}")

json.dump({"about": "End-to-end scenarios built from 20 real Taskmaster-1 auto-repair dialogues (CC BY 4.0, Byrne et al. 2019) by scripts/taskmaster-build.py; see its docstring for the procedure.", "clock": "2026-12-14T09:00:00+11:00", "goals": goals}, open("tests/taskmaster/goals.json", "w", encoding="utf-8"), indent=1, ensure_ascii=False)
print(f"{len(pool)} eligible of {len(dialogs)} auto-repair dialogues; 20 drawn.")
print("\n".join(rows))
