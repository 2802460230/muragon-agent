/**
 * Turns a plain-text export of a real conversation into structured messages, with personal details removed.
 *
 * File format (one conversation per file):
 *   channel: sms                 optional: sms | email | web | phone_transcript (default sms)
 *   synthetic: true              optional: only for sample files we write ourselves
 *   Customer: first message
 *   Business: reply, which may run
 *   over several lines
 *   Customer: ...
 *
 * Speaker labels accepted: Customer / Client / Them, and Business / Staff / Us / Me.
 */

export type Speaker = "customer" | "business";
export type ParsedConversation = {
  channel: "sms" | "email" | "web" | "phone_transcript";
  synthetic: boolean;
  messages: { from: Speaker; text: string }[];
  redactions: number;
};

const LABELS: [RegExp, Speaker][] = [
  [/^(customer|client|them)\s*:\s*/i, "customer"],
  [/^(business|staff|us|me)\s*:\s*/i, "business"],
];

const REDACTIONS: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[EMAIL]"],
  [/(\+?61\s?|0)[2-478](\s?\d){8}\b/g, "[PHONE]"],
  [/\(0[2-478]\)\s?\d{4}\s?\d{4}/g, "[PHONE]"],
  [
    /\b\d{1,5}[A-Za-z]?(\/\d+)?\s+([A-Z][a-z]+\s){1,3}(Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Court|Ct|Place|Pl|Crescent|Cres|Parade|Pde|Way|Close|Cl|Terrace|Tce|Boulevard|Blvd|Highway|Hwy)\b\.?/g,
    "[ADDRESS]",
  ],
  [/\b(I'?m|I am|my name is|my name's|this is|it'?s)\s+([A-Z][a-z]+)(\s+[A-Z][a-z]+)?\b/g, "$1 [NAME]"],
  [/\b(thanks|thank you|cheers|regards),?\s+([A-Z][a-z]+)\s*$/gim, "$1, [NAME]"],
];

const NAME_INTRO = /\b(?:I'?m|I am|my name is|my name's|this is|it'?s)\s+([A-Z][a-z]+)(?:\s+([A-Z][a-z]+))?\b/g;

/** Names people give for themselves anywhere in the conversation, so later mentions ("Thanks Kim") are removed too. */
export function namesIn(texts: string[]): string[] {
  const names = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(NAME_INTRO)) [m[1], m[2]].forEach((n) => n && names.add(n));
  return [...names];
}

export function redact(text: string, knownNames: string[] = []): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const n of knownNames) {
    out = out.replace(new RegExp(`\\b${n}\\b`, "g"), () => {
      count++;
      return "[NAME]";
    });
  }
  for (const [re, rep] of REDACTIONS) {
    out = out.replace(re, (...m) => {
      count++;
      return rep.replace("$1", String(m[1] ?? ""));
    });
  }
  return { text: out, count };
}

export function parseConversation(raw: string): ParsedConversation {
  let channel: ParsedConversation["channel"] = "sms";
  let synthetic = false;
  const messages: { from: Speaker; text: string }[] = [];
  for (const line of raw.replace(/\r/g, "").split("\n")) {
    const header = line.match(/^(channel|synthetic)\s*:\s*(.+)$/i);
    if (header && messages.length === 0) {
      if (header[1]!.toLowerCase() === "channel") channel = header[2]!.trim() as ParsedConversation["channel"];
      else synthetic = header[2]!.trim().toLowerCase() === "true";
      continue;
    }
    const label = LABELS.find(([re]) => re.test(line));
    if (label) messages.push({ from: label[1], text: line.replace(label[0], "").trim() });
    else if (line.trim() && messages.length) messages[messages.length - 1]!.text += `\n${line.trim()}`;
  }
  let redactions = 0;
  const names = namesIn(messages.map((m) => m.text));
  const clean = messages.map((m) => {
    const r = redact(m.text, names);
    redactions += r.count;
    return { ...m, text: r.text };
  });
  return { channel, synthetic, messages: clean, redactions };
}

/** Groups messages into customer turns, each paired with what staff replied next. */
export function toTurns(messages: { from: Speaker; text: string }[]) {
  let i = 0;
  const opener: string[] = [];
  while (i < messages.length && messages[i]!.from === "business") opener.push(messages[i++]!.text);
  const turns: { customer: string; staffReply: string }[] = [];
  while (i < messages.length) {
    const c: string[] = [];
    const s: string[] = [];
    while (i < messages.length && messages[i]!.from === "customer") c.push(messages[i++]!.text);
    while (i < messages.length && messages[i]!.from === "business") s.push(messages[i++]!.text);
    turns.push({ customer: c.join("\n"), staffReply: s.join("\n") });
  }
  return { opener: opener.length ? opener.join("\n") : undefined, turns };
}
