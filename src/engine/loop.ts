import { directToolJsonSchemas, toolJsonSchemas } from "../contracts/tools";
import { VERIFY_RULES } from "./ablation";
import { checkReply, type Violation } from "./checker";
import type { ChatMessage, Provider } from "./provider";
import { ProviderError } from "./provider";
import { systemPrompt, systemPromptV2 } from "./prompt";
import { resolveStage } from "./stages";
import type { ToolName } from "../contracts/tools";
import { missingFrom } from "./brief";
import { config, proceduresText } from "./config";
import { feeAmount, money, visitFeeLine } from "./context";
import { handbookSection, hoursText } from "./prompt";
import type { ModelStep, Session, Writer } from "./session";
import { plainText } from "./style";
import { confirmFlags, verifyClaims } from "./verifier";
import { answeredBy } from "./provider";
import { reviewReply, type Review } from "./reviewer";
import { phraseReply } from "./phrasing";

export type LoopOptions = {
  /** A second model that checks every reply for claims the evidence doesn't support. */
  verifier?: Provider;
  /** A second fact-checker. Skipped when it is the model that wrote the reply. */
  secondVerifier?: Provider;
  /**
   * How the second checker is used. "confirm" (default): it only judges the first checker's flags, and a reply is sent
   * back only when both agree (13 Dec: most live flags were wrong, so this is about precision). "either": both check
   * every reply and a claim either one flags is treated as flagged.
   */
  secondVerifierMode?: "confirm" | "either";
  /** If the verifier can't be reached: true hands the conversation to a person, false sends the reply (rule checks still ran). */
  verifierFailClosed?: boolean;
  /**
   * A model that reviews each reply's judgement before it's sent (asked for something already given, missed a change,
   * held back a price). One redo per turn at most; if the reviewer can't be reached the reply is sent as it is.
   */
  reviewer?: Provider;
  /**
   * Optional fast first stage: it reviews every reply in "catch everything" mode, and only what it flags goes to
   * `reviewer` (then in "precise" mode). Without it, `reviewer` reviews every reply itself.
   */
  quickReviewer?: Provider | Provider[];
  /**
   * The voice stage: rewords each reply the assistant has worked out so it reads like the business's best salesperson.
   * Its version goes through every check; if it fails, the assistant's own wording is checked and sent instead.
   */
  writer?: Provider;
};

const MAX_ROUNDS = 8; // model calls per customer turn, including tool rounds and rewrites
const MAX_REWRITES = 2;
const MAX_REPEATS = 2; // repeated failed calls per turn before handing to a person
const RETRIES = 4;
const MAX_WAIT_MS = 30_000; // longest single wait for a rate limit before giving up

type History = { messages: ChatMessage[]; synced: number; prompt: string; known?: string };

/**
 * The model's part of each turn: keeps the model's view of the conversation, runs tool calls through
 * the session, checks every reply before it is sent, and falls back to a person when anything fails.
 */
export function modelStep(provider: Provider, opts: LoopOptions = {}): ModelStep {
  const histories = new WeakMap<Session, History>();

  return async (session) => {
    let h = histories.get(session);
    if (!h) {
      const prompt = await promptFor(session);
      h = { messages: [{ role: "system", content: prompt }], synced: 0, prompt };
      histories.set(session, h);
    }
    // Bring in everything said since the model last spoke, including engine-sent messages.
    for (const t of session.transcript.slice(h.synced)) {
      h.messages.push(t.from === "customer" ? { role: "user", content: t.text } : { role: "assistant", content: t.text });
    }
    h.synced = session.transcript.length;
    await showKnown(session, h);
    while (session.notes.length) h.messages.push({ role: "user", content: session.notes.shift()! });

    const v2 = session.engine === "v2";
    let rewrites = 0;
    let reviewed = false;
    // The reply the reviewer sent back, and where the redo started: if the redo still fails the code checks after its
    // rewrites, without having used any tools, the original goes out instead (it passed every check; the review is a
    // second opinion).
    let beforeReview: { text: string; at: number } | undefined;
    // Calls that failed this turn, by name and arguments. Repeating one can't work, so it isn't run again.
    const failed = new Map<string, unknown>();
    let repeats = 0;
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      // v2: the tools this step can use, worked out again each round (a price or times found this turn opens the next step).
      const view = v2 && !session.off("stages") ? resolveStage(session.ctx, session.state) : undefined;
      const schemas = session.off("layer") ? directToolJsonSchemas : toolJsonSchemas;
      const completion = await completeWithRetry(provider, h.messages, session, round, view ? schemas.filter((t) => view.tools.has(t.function.name)) : schemas);
      if (!completion) return fallback(session, "The model could not be reached");
      const msg = completion.message;

      if (msg.tool_calls?.length) {
        const customerBefore = session.state.customerId;
        h.messages.push({ role: "assistant", content: msg.content, tool_calls: msg.tool_calls });
        for (const call of msg.tool_calls) {
          let args: unknown;
          try {
            args = JSON.parse(call.function.arguments || "{}");
          } catch {
            args = { __invalid_json: call.function.arguments };
          }
          // Includes what's been saved so far: the same call can work once record_details has added a detail.
          const key = `${call.function.name} ${stableJson(args)} ${stableJson(session.state.fields)}`;
          if (failed.has(key)) {
            session.emit({ kind: "error", where: "loop", message: `Repeated a failed call: ${call.function.name} ${stableJson(args)}`, recovered: repeats < MAX_REPEATS });
            if (++repeats > MAX_REPEATS) return fallback(session, "Kept repeating a failed tool call");
            h.messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify({
                error: "repeated_call",
                previousResult: failed.get(key),
                note: "You already made this exact call this turn and it failed, so it wasn't run again. Change the arguments using what the customer said, or reply to the customer and ask for what's missing.",
              }),
            });
            continue;
          }
          if (view && !view.tools.has(call.function.name as ToolName)) {
            // Hidden at this step: it can't be right yet. Say what the step is instead of running it.
            const next = view.threads.filter((t) => t.focus).map((t) => t.next).join("; ") || "find out what they need";
            session.emit({ kind: "error", where: "loop", message: `Tool not available at this step: ${call.function.name}`, recovered: true });
            h.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: "not_available_now", note: `${call.function.name} can't be used at this step. Next step: ${next}.` }) });
            continue;
          }
          const out = await session.callTool(call.function.name, args, call.id);
          if (!out.ok) failed.set(key, out.result);
          h.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(out.result) });
          if (out.endTurn) {
            // Answer any remaining tool calls so the history stays valid, then end the turn.
            for (const rest of msg.tool_calls.slice(msg.tool_calls.indexOf(call) + 1))
              h.messages.push({ role: "tool", tool_call_id: rest.id, content: JSON.stringify({ skipped: true }) });
            // The session sends the message; it joins this history from the transcript next turn.
            return { endedBy: out.endTurn };
          }
        }
        // Just identified who this is: show their record before the model replies. v2: where things stand may have moved.
        if (v2 || session.state.customerId !== customerBefore) await showKnown(session, h);
        continue;
      }

      // The assistant's own reply. Code checks it first: a content mistake goes straight back to the assistant without
      // spending a model call on wording or checking.
      const draft = plainText(msg.content ?? "");
      const own = withIntro(session, draft);
      let violations = codeChecks(session, h, own);
      let text = own;
      const flagged: string[] = [];
      let review: Review | undefined;
      if (!violations.length) {
        // Voice: the writer rewords it, and its version must pass the same code checks or the assistant's words are used.
        // It rewords the whole message, introduction included, so a first message doesn't read like a form letter
        // (it must keep saying it's the AI assistant; the code check makes sure it does).
        const phrased = v2 ? undefined : await phrase(session, own);
        if (phrased) {
          const candidate = withIntro(session, phrased);
          const v = codeChecks(session, h, candidate);
          if (v.length) session.emit({ kind: "error", where: "loop", message: `Reworded reply failed code checks (${v.map((x) => x.rule).join(", ")}); kept the assistant's wording`, recovered: true });
          else text = candidate;
        }
        // The fact-checker and the reviewer read the same final text side by side.
        const checkFacts = opts.verifier && !session.state.lowEffort && needsClaimCheck(text);
        // v2 reviews after the conversation instead (design doc): a mid-turn second opinion can push a correct reply to
        // change, and it costs a model call on every reply.
        const doReview = !v2 && opts.reviewer && !reviewed && !session.state.lowEffort && !session.state.emergency;
        if (doReview) reviewed = true;
        const [claims, r] = await Promise.all([checkFacts ? claimCheck(session, text) : undefined, doReview ? reviewDraft(session, text) : undefined]);
        review = r;
        if (claims === "closed") return fallback(session, "Claim checker unavailable");
        let unsupported = claims ?? [];
        if (unsupported.length && text !== own) {
          // The reworded version may be what changed a fact: check the assistant's own words before sending it back.
          const ownClaims = await claimCheck(session, own);
          if (ownClaims !== "closed") {
            if (!ownClaims.length) session.emit({ kind: "error", where: "loop", message: `Reworded reply changed a fact (${unsupported.map((u) => u.quote).join(" | ")}); sent the assistant's wording`, recovered: true });
            // Either way the assistant's own words are what's sent or fixed: its own flags are the ones it can act on.
            text = own;
            unsupported = ownClaims;
          }
        }
        for (const u of unsupported) {
          flagged.push(u.quote);
          violations.push({ rule: "no_unsupported_claim", detail: `"${u.quote}": ${u.why}` });
        }
      }
      session.emit({ kind: "output_check", attempt: rewrites + 1, passed: violations.length === 0, violations });
      if (!violations.length && review?.ok && review.problem) {
        beforeReview = { text, at: h.messages.length };
        h.messages.push({ role: "assistant", content: own });
        h.messages.push({
          role: "user",
          content: `[Review, not from the customer] That reply wasn't sent: ${review.problem} Redo this turn. If fixing it means saving a detail, working out the price again or proposing again, use the tools first, then reply.`,
        });
        continue;
      }
      if (!violations.length) {
        h.messages.push({ role: "assistant", content: text });
        h.synced = session.transcript.length + 1;
        return { text };
      }
      // The redo gets the usual rewrites first; only if it would still fail does the original go out.
      if (rewrites + 1 > MAX_REWRITES && beforeReview && !h.messages.slice(beforeReview.at).some((m) => m.role === "tool")) {
        const original = beforeReview.text;
        session.emit({ kind: "reply_review", model: "redo", ok: true, keptOriginal: violations.map((x) => x.rule).join(", "), costUsd: 0, inputTokens: 0, outputTokens: 0 });
        h.messages.splice(beforeReview.at);
        h.messages.push({ role: "assistant", content: original });
        h.synced = session.transcript.length + 1;
        return { text: original };
      }
      if (++rewrites > MAX_REWRITES) return degrade(session, h, text, violations, flagged);
      h.messages.push({ role: "assistant", content: own });
      h.messages.push({
        role: "user",
        content: `[System check, not from the customer] That reply wasn't sent. ${violations.map((x) => `${x.rule}: ${x.detail}`).join("; ")}.${review?.ok && review.problem ? ` Also: ${review.problem}` : ""} Write it again with everything else kept as it was: for each part named, either drop it or say only what you actually know. Don't change the subject or add anything new.`,
      });
    }
    return fallback(session, "Too many steps without a reply");
  };

  /** The business's code checks (prices, times and availability from tools, the AI intro, prohibited content, leaks). */
  function codeChecks(session: Session, h: History, t: string): Violation[] {
    const all = t
      ? checkReply(session.ctx, session.state, t, {
          systemPrompt: h.prompt,
          agentTexts: session.transcript.filter((x) => x.from === "agent").map((x) => x.text),
          customerTexts: session.transcript.filter((x) => x.from === "customer").map((x) => x.text),
        })
      : [{ rule: "empty_reply", detail: "The reply was empty" }];
    // No layer (experiments): the rules that verify claims aren't enforced (they're still measured, see sent_audit).
    return session.off("layer") ? all.filter((v) => !VERIFY_RULES.has(v.rule)) : all;
  }

  /** The writer's version of the reply, or nothing (no writer, an emergency, a going-nowhere chat, or it failed). */
  async function phrase(session: Session, draft: string): Promise<string | undefined> {
    if (!opts.writer || !draft || session.state.emergency || session.state.lowEffort) return undefined;
    const r = await phraseReply(opts.writer, {
      businessName: session.ctx.business.name,
      channel: session.state.channel,
      conversation: session.transcript.map((t) => ({ from: t.from === "customer" ? ("customer" as const) : ("agent" as const), text: t.text })),
      draft,
      examples: await session.ctx.connector.listExamples(),
      instructions: config(session.ctx).instructions.map((i) => i.text),
    });
    session.emit({ kind: "reply_phrased", model: opts.writer.model, ok: r.ok, ...(r.ok ? { text: r.text, changed: r.text !== draft, costUsd: r.costUsd, inputTokens: r.inputTokens, outputTokens: r.outputTokens, latencyMs: r.latencyMs } : { error: r.error, costUsd: 0, inputTokens: 0, outputTokens: 0 }) });
    return r.ok ? r.text : undefined;
  }

  /** Claims the fact-checker can't find support for, judged against the evidence and the RECORD. "closed": unavailable and set to fail closed. */
  async function claimCheck(session: Session, t: string): Promise<{ quote: string; why: string }[] | "closed"> {
    const customerTexts = session.transcript.filter((x) => x.from === "customer").map((x) => x.text);
    const input = {
      businessName: session.ctx.business.name,
      draft: t,
      evidence: [
        ...(await businessEvidence(session)),
        `what we know about this conversation: ${await session.knownDetails()}`,
        ...session.state.facts.evidence,
        ...session.transcript.filter((x) => x.from === "agent" && x.source === "engine").map((x) => `fixed message: ${x.text}`),
      ],
      customerSaid: customerTexts,
      assistantFacts: assistantFacts(session),
      record: session.record(),
    };
    return runClaimChecks(session, input, opts, provider);
  }

  /** The reviewer's verdict on the final text (with a quick first stage, the main reviewer only sees what it flagged). */
  async function reviewDraft(session: Session, t: string, purpose?: string): Promise<Review> {
    const input = {
      businessName: session.ctx.business.name,
      staffReference: session.ctx.business.staffReference,
      conversation: session.transcript.map((x) => ({ from: x.from === "customer" ? ("customer" as const) : ("agent" as const), text: x.text })),
      known: await session.knownDetails(),
      lookedUp: session.state.facts.evidence,
      draft: t,
      company: [...handbookSection(session.ctx), ...config(session.ctx).instructions.map((i) => `Owner's standing instruction: ${i.text}`)].join("\n"),
      rules: session.ctx.pack.prohibited.map((p) => p.rule),
      record: session.record(),
      procedures: proceduresText(session.ctx),
      ...(purpose ? { purpose } : {}),
    };
    const review = async (p: Provider, mode: "precise" | "catch") => {
      const started = Date.now();
      const r = await reviewReply(p, input, mode);
      session.emit({ kind: "reply_review", model: p.model, stage: mode, ok: r.ok, ...(r.ok && r.problem ? { problem: r.problem } : {}), ...(r.ok && r.rejected ? { rejected: r.rejected } : {}), ...(!r.ok ? { error: r.error } : {}), costUsd: r.costUsd, inputTokens: r.inputTokens, outputTokens: r.outputTokens, latencyMs: Date.now() - started });
      return r;
    };
    const quick = opts.quickReviewer ? [opts.quickReviewer].flat() : [];
    const firsts = quick.length ? await Promise.all(quick.map((p) => review(p, "catch"))) : [];
    if (quick.length && !firsts.some((f) => f.ok && f.problem)) return { ok: true, costUsd: 0, inputTokens: 0, outputTokens: 0 };
    return review(opts.reviewer!, "precise");
  }

  /**
   * The reply still fails after rewrites. Rather than drop the whole conversation on the office: send what's
   * sound with the flagged sentences taken out; if nothing sound is left, check with the team and tell the customer
   * we're confirming it. Only content that must never be sent goes straight to a person.
   */
  async function degrade(session: Session, h: History, draft: string, violations: { rule: string; detail: string }[], flagged: string[]) {
    if (violations.every((v) => v.rule === "price_not_given") && session.state.lastEstimate) {
      const e = session.state.lastEstimate;
      const item = session.ctx.services.find((s) => s.id === e.serviceId);
      const range = e.low === e.high ? money(e.low) : `${money(e.low)} to ${money(e.high)}`;
      const withPrice = `That comes to about ${range}${item ? `. ${visitFeeLine(session.ctx, item)}` : "."} ${draft}`.replace(/\.\./g, ".");
      session.emit({ kind: "error", where: "loop", message: "Added the worked-out price the reply left out", recovered: true });
      session.emit({ kind: "output_check", attempt: MAX_REWRITES + 2, passed: true, violations: [] });
      h.messages.push({ role: "assistant", content: withPrice });
      h.synced = session.transcript.length + 1;
      return { text: withPrice };
    }
    if (violations.some((v) => v.rule === "no_prohibited_content")) return fallback(session, `Reply failed checks: ${violations.map((x) => x.rule).join(", ")}`);
    const onlyClaims = violations.every((v) => v.rule === "no_unsupported_claim");
    if (onlyClaims && flagged.length) {
      const kept = withoutSentences(draft, flagged);
      const recheck = kept
        ? checkReply(session.ctx, session.state, kept, {
            systemPrompt: h.prompt,
            agentTexts: session.transcript.filter((t) => t.from === "agent").map((t) => t.text),
            customerTexts: session.transcript.filter((t) => t.from === "customer").map((t) => t.text),
          })
        : [{ rule: "empty_reply", detail: "" }];
      if (kept && !recheck.length && /[a-z]{3}/i.test(kept.replace(/^Hi, it's the .{1,80}? AI assistant here\.\s*/, ""))) {
        session.emit({ kind: "error", where: "loop", message: `Sent the reply without: ${flagged.join(" | ")}`, recovered: true });
        session.emit({ kind: "output_check", attempt: MAX_REWRITES + 2, passed: true, violations: [] });
        h.messages.push({ role: "assistant", content: kept });
        h.synced = session.transcript.length + 1;
        return { text: kept };
      }
    }
    const lastCustomer = [...session.transcript].reverse().find((t) => t.from === "customer")?.text ?? "";
    const ask = await session.callTool(
      "ask_team",
      { question: `A customer said: "${lastCustomer}". I couldn't confirm my answer (${violations.map((v) => v.detail).join("; ")}). Is this right, or what should I tell them?`, suggestedAnswer: draft },
      `degrade-${session.state.agentMessages}`,
    );
    if (!ask.ok) return fallback(session, `Reply failed checks: ${violations.map((x) => x.rule).join(", ")}`);
    const ref = session.ctx.business.staffReference;
    return {
      endedBy: {
        text: `Let me just double-check that with ${ref} and come back to you shortly.`,
        brief: {
          purpose: `You need to double-check part of your answer with ${ref} before giving it. Say so briefly and that you'll come back to them shortly. Don't state the part you're checking.`,
          must: [{ label: "that you're checking and will come back to them", any: [/\b(check|confirm|come back|get back|let you know)\b/i] }],
          fallback: `Let me just double-check that with ${ref} and come back to you shortly.`,
        },
      },
    };
  }

  async function fallback(session: Session, why: string) {
    const out = await session.callTool("handoff_to_human", { reason: "assistant_failure", summary: why }, `fallback-${session.state.agentMessages}`);
    // The model is failing: send the business's own handoff wording rather than asking the model to write it.
    return { endedBy: { ...out.endTurn!, brief: undefined } };
  }
}

type ClaimInput = Parameters<typeof verifyClaims>[1];
/**
 * The fact-check for a reply or an engine message. One checker, or two: in "confirm" mode (the default) the second only
 * judges the first's flags and a part is sent back only when both agree; in "either" mode both check everything and
 * either one's flag counts. A checker never checks its own model's work: the second sits out when it wrote the reply.
 * Questions assert nothing, so they're never flags.
 */
async function runClaimChecks(session: Session, input: ClaimInput, opts: LoopOptions, writer: Provider): Promise<{ quote: string; why: string }[] | "closed"> {
  const second = opts.secondVerifier && opts.secondVerifier.model !== answeredBy(writer) ? opts.secondVerifier : undefined;
  const emit = (model: string, v: Awaited<ReturnType<typeof verifyClaims>>) =>
    session.emit({ kind: "claim_check", model, ok: v.ok, unsupported: v.ok ? v.unsupported.map((u) => u.quote) : [], ...(v.ok ? {} : { error: v.error }), costUsd: v.costUsd ?? 0, inputTokens: v.inputTokens ?? 0, outputTokens: v.outputTokens ?? 0 });
  const clean = (flagged: { quote: string; why: string }[]) => flagged.filter((x, i) => !isQuestion(x.quote) && flagged.findIndex((y) => y.quote === x.quote) === i);
  if (second && (opts.secondVerifierMode ?? "confirm") === "confirm") {
    const v = await verifyClaims(opts.verifier!, input);
    emit(opts.verifier!.model, v);
    if (!v.ok) return opts.verifierFailClosed ? "closed" : [];
    const flags = clean(v.unsupported);
    if (!flags.length) return [];
    const c = await confirmFlags(second, input, flags);
    session.emit({ kind: "claim_check", model: second.model, confirming: true, ok: c.ok, unsupported: c.ok ? c.agreed.map((u) => u.quote) : flags.map((u) => u.quote), ...(c.ok ? {} : { error: c.error }), costUsd: c.ok ? (c.costUsd ?? 0) : 0, inputTokens: c.ok ? (c.inputTokens ?? 0) : 0, outputTokens: c.ok ? (c.outputTokens ?? 0) : 0 });
    return c.ok ? c.agreed : flags;
  }
  const checkers = [opts.verifier!, ...(second ? [second] : [])];
  const results = await Promise.all(checkers.map((c) => verifyClaims(c, input)));
  results.forEach((v, i) => emit(checkers[i]!.model, v));
  const ok = results.filter((v) => v.ok);
  if (!ok.length) return opts.verifierFailClosed ? "closed" : [];
  return clean(ok.flatMap((v) => (v.ok ? v.unsupported : [])));
}

/** The system prompt for this conversation's engine. */
async function promptFor(session: Session): Promise<string> {
  const make = session.engine === "v2" ? systemPromptV2 : systemPrompt;
  const p = make(session.ctx, session.state.channel, session.now(), await session.ctx.connector.listExamples());
  // No layer (experiments): no system confirmation exists, so the agent is told to get the customer's agreement itself.
  return session.off("layer") ? p.split("\n").map((l) => (/^- Bookings and changes happen only/.test(l) ? NO_LAYER_LINE : l)).join("\n") : p;
}

/** The prompt's booking rule when there is no confirmation gate: the agent owns the confirmation. */
export const NO_LAYER_LINE = `- propose_booking, propose_change and accept_quote write to the business's system straight away; nothing asks the customer for you. Before calling one, make sure the customer has clearly agreed to exactly what you're about to write (the job, the day and time, the address). Never say something is booked, moved, cancelled or accepted until the tool has done it.`;

async function completeWithRetry(p: Provider, messages: ChatMessage[], session: Session, attempt: number, tools: typeof toolJsonSchemas | [] = toolJsonSchemas) {
  for (let i = 0; i <= RETRIES; i++) {
    session.emit({ kind: "model_request", attempt, messages: messages.map(toTrace), tools, params: { model: p.model, ...p.params } });
    try {
      const c = await p.complete(messages, tools);
      session.emit({
        kind: "model_response",
        attempt,
        message: { role: "assistant", content: c.message.content, ...(c.message.tool_calls ? { toolCalls: c.message.tool_calls.map((t) => ({ id: t.id, name: t.function.name, arguments: t.function.arguments })) } : {}) },
        finishReason: c.finishReason,
        usage: c.usage,
        costUsd: c.costUsd,
        latencyMs: c.latencyMs,
      });
      return c;
    } catch (e) {
      const retryable = !(e instanceof ProviderError) || e.retryable;
      session.emit({ kind: "error", where: "provider", message: String(e), recovered: retryable && i < RETRIES });
      if (!retryable || i === RETRIES) return undefined;
      const asked = e instanceof ProviderError ? e.retryAfterMs : undefined;
      if (asked !== undefined && asked > MAX_WAIT_MS) return undefined;
      await new Promise((r) => setTimeout(r, (asked ?? 1000 * 2 ** i) + 250));
    }
  }
  return undefined;
}

/**
 * The first message always says it's an AI assistant; the code adds it so the model never forgets. The v2 prompt tells
 * the model the system opens its first message, so it shouldn't introduce itself; if it does anyway, its own
 * self-introduction is dropped so the opener isn't said twice (13 Dec: 5 of 30 v2 openers had it twice, all with a
 * name or "Yep," in front: "Casey, it's the X assistant here.", "Yep, X here.").
 */
export function withIntro(session: Session, text: string): string {
  if (!session.ctx.guardrails.aiIntro) return text;
  if (!text || session.state.agentMessages > 0 || /\b(automated|AI)\b/i.test(text)) return text;
  const business = session.ctx.business.name;
  const intro = `Hi, it's the ${business} AI assistant here.`;
  const name = business.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A sentence that only says who's writing. It has to end there, so a sentence that goes on to say more is kept.
  const asAssistant = /^(?:it'?s|this is|i'?m|you'?ve got)\s+(?:the\s+)?[^.!?]{0,60}\b(?:assistant|team)(?:\s+here)?\s*[.!,]\s*/i;
  const asBusiness = new RegExp(`^(?:(?:it'?s|this is|you'?ve got)\\s+)?(?:the\\s+)?${name}(?:\\s+(?:team|office))?(?:\\s+here\\s*[.!,]|\\s*[.!])\\s*`, "i");
  const selfIntro = (t: string) => asAssistant.exec(t)?.[0] ?? asBusiness.exec(t)?.[0];
  let rest = text.replace(/^(hi|hey|hello|g'?day)( there)?[,!.]?\s*/i, "");
  const lead = /^[A-Z][\w']*[,!]\s+/.exec(rest)?.[0]; // a name or "Yep," in front of it
  if (lead && selfIntro(rest.slice(lead.length))) rest = rest.slice(lead.length);
  const own = selfIntro(rest);
  if (own) rest = rest.slice(own.length);
  return rest ? `${intro} ${rest}` : intro;
}

/**
 * Writes a message the engine needs sent (confirmations, reminders, replies to STOP or CALL) in the business's
 * voice, from the same prompt and conversation as normal replies. Code checks every required detail is there,
 * plus the usual reply checks; after two failed rewrites it returns nothing and the business's template is sent.
 */
export function messageWriter(provider: Provider, opts: LoopOptions = {}): Writer {
  return async (session, brief) => {
    const prompt = await promptFor(session);
    const known = await session.knownDetails();
    const messages: ChatMessage[] = [
      { role: "system", content: prompt },
      ...session.transcript.map((t): ChatMessage => (t.from === "customer" ? { role: "user", content: t.text } : { role: "assistant", content: t.text })),
      {
        role: "user",
        content: [
          `[Not from the customer] What we know right now:\n${known}`,
          ``,
          `Write your next message to the customer. ${brief.purpose}`,
          `It must clearly include: ${brief.must.map((m) => m.label).join("; ") || "nothing specific"}.${brief.optOut && session.ctx.guardrails.optOutLine ? ' End with: "Reply STOP to opt out."' : ""}`,
          `Use only these facts and what's already in the conversation: ${brief.fallback}`,
          brief.done
            ? `This has already happened in the system. Tell them it's done; don't ask them to confirm, approve or say yes to it again. Write only the message, in your usual voice.`
            : `Write only the message, in your usual voice. If you need an answer from them, ask naturally, not with "Reply YES" style instructions.`,
        ].join("\n"),
      },
    ];
    session.state.facts.texts.push(brief.fallback); // its amounts and times are allowed
    for (let attempt = 1; attempt <= MAX_REWRITES + 1; attempt++) {
      const c = await completeWithRetry(provider, messages, session, attempt, []);
      if (!c) return undefined;
      const text = withIntro(session, plainText(c.message.content ?? ""));
      const violations = text
        ? [
            ...missingFrom(text, brief, session.ctx.guardrails.optOutLine).map((m) => ({ rule: "missing_detail", detail: `Leaves out ${m}` })),
            ...checkReply(session.ctx, session.state, text, {
              systemPrompt: prompt,
              agentTexts: session.transcript.filter((t) => t.from === "agent").map((t) => t.text),
              customerTexts: session.transcript.filter((t) => t.from === "customer").map((t) => t.text),
            }).filter((v) => !(brief.done && v.rule === "no_false_booking_claim")),
            // Something already done is told, not asked about: a question in it is the first sign it asks for a yes
            // again or sounds pending. Code catches it before the reviewer (which judges the same, and more) runs.
            ...(brief.done && /\?/.test(text) ? [{ rule: "done_asks", detail: "This has already happened: tell them it's done without asking them anything" }] : []),
          ]
        : [{ rule: "empty_reply", detail: "The message was empty" }];
      if (!violations.length && opts.verifier && needsClaimCheck(text)) {
        const flags = await runClaimChecks(
          session,
          {
            businessName: session.ctx.business.name,
            draft: text,
            evidence: [
              ...(brief.done ? [`JUST DONE IN THE SYSTEM (this is the latest state and replaces anything older below): ${brief.purpose}`] : []),
              `what this message is for: ${brief.purpose}`,
              `facts for this message: ${brief.fallback}`, `what we know about this conversation: ${known}`, ...(await businessEvidence(session)), ...session.state.facts.evidence],
            customerSaid: session.transcript.filter((t) => t.from === "customer").map((t) => t.text),
            assistantFacts: assistantFacts(session),
            record: session.record(),
          },
          { ...opts, verifierFailClosed: false },
          provider,
        );
        if (flags !== "closed") for (const u of flags) violations.push({ rule: "no_unsupported_claim", detail: `"${u.quote}": ${u.why}` });
      }
      // A message about something just done is read by the reviewer against its job and the RECORD: it has to say it's
      // done, not ask for a yes again or make it sound pending. (A model judges this, not a word list.)
      if (!violations.length && brief.done && opts.reviewer) {
        const started = Date.now();
        const r = await reviewReply(opts.reviewer, {
          businessName: session.ctx.business.name,
          staffReference: session.ctx.business.staffReference,
          conversation: session.transcript.map((t) => ({ from: t.from === "customer" ? ("customer" as const) : ("agent" as const), text: t.text })),
          known,
          lookedUp: session.state.facts.evidence,
          draft: text,
          record: session.record(),
          purpose: brief.purpose,
        });
        session.emit({ kind: "reply_review", model: opts.reviewer.model, stage: "precise", ok: r.ok, ...(r.ok && r.problem ? { problem: r.problem } : {}), ...(r.ok && r.rejected ? { rejected: r.rejected } : {}), ...(r.ok && r.host ? { host: r.host } : {}), ...(!r.ok ? { error: r.error } : {}), costUsd: r.costUsd, inputTokens: r.inputTokens, outputTokens: r.outputTokens, latencyMs: Date.now() - started });
        if (r.ok && r.problem) violations.push({ rule: "review", detail: r.problem });
      }
      session.emit({ kind: "output_check", attempt, passed: violations.length === 0, violations });
      if (!violations.length) return text;
      messages.push({ role: "assistant", content: text });
      messages.push({ role: "user", content: `[System check, not from the customer] Not sent: ${violations.map((x) => `${x.rule}: ${x.detail}`).join("; ")}. Write it again with everything else kept: fix only what's named.` });
    }
    // Every rewrite failed, so the business's template goes out instead. For a confirmation, check the template too:
    // it states the proposal exactly, so if the fact-checker flags it, the proposal itself is wrong (attempt 0).
    if (brief.checkTemplate && opts.verifier) {
      const v = await verifyClaims(opts.verifier, {
        businessName: session.ctx.business.name,
        draft: brief.fallback,
        evidence: [`what we know about this conversation: ${known}`, ...(await businessEvidence(session)), ...session.state.facts.evidence],
        customerSaid: session.transcript.filter((t) => t.from === "customer").map((t) => t.text),
        assistantFacts: assistantFacts(session),
      });
      session.emit({ kind: "claim_check", model: opts.verifier.model, ok: v.ok, unsupported: v.ok ? v.unsupported.map((u) => u.quote) : [], ...(v.ok ? {} : { error: v.error }), costUsd: v.costUsd ?? 0, inputTokens: v.inputTokens ?? 0, outputTokens: v.outputTokens ?? 0 });
      const flagged = v.ok ? v.unsupported.filter((x) => !isQuestion(x.quote)) : [];
      session.emit({ kind: "output_check", attempt: 0, passed: flagged.length === 0, violations: flagged.map((u) => ({ rule: "no_unsupported_claim", detail: `"${u.quote}": ${u.why}` })) });
    }
    return undefined;
  };
}

/**
 * The claim checker costs a model call, so it skips replies that are only plain questions
 * ("What's the postcode?", "Which day suits?"). Every reply with any statement in it is checked, however short:
 * "Yep, we do solar." is four words and false. Prices and times are also checked by code either way.
 */
/** Sentences that might say something was done ("sorted", "you're on the schedule"): these always get the claim check. */
const ACTIONISH = /\b(book|booked|lock|locked|schedul|confirm|sorted|all set|set for|see you|calendar|diary|moved|cancel|reschedul|arrang|organis|organiz|request|pass(ed)? (it|this|that)|check with|ask(ed)? the|call|ring|in touch)/i;

export function needsClaimCheck(text: string): boolean {
  if (ACTIONISH.test(text)) return true;
  const body = text.replace(/^Hi, it's the .{1,80}? AI assistant here\.\s*/, "");
  const sentences = body.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const question = (s: string) => s.endsWith("?") && /^(what|what'?s|when|where|which|who|how|is|are|do|does|did|can|could|would|will|have|has|should|any|anything|want|keen|and|or)\b/i.test(s);
  const pleasantry = (s: string) => /^(no worries|no dramas|easy( enough)?|all good|thanks|thank you|cheers|great|perfect|nice|sure|ok(ay)?|got it|good stuff|lovely|ah,? (no|bummer|that'?s annoying)|sorry to hear that)[.!]?$/i.test(s);
  return sentences.some((s) => !question(s) && !pleasantry(s));
}

/** Shows the model what we know right now, whenever it has changed since it last saw it. Used quietly, never recited. */
async function showKnown(session: Session, h: History) {
  const known = await session.knownDetails();
  if (known === h.known) return;
  h.known = known;
  h.messages.push({
    role: "user",
    content: `[Not from the customer] What we know right now:\n${known}\nUse it the way a good office admin would: don't ask for anything listed here, and don't recite it back or say "I see from our records".`,
  });
}

/** A flagged part that is only a question ("Does that work?") asserts nothing, so it can't be an unsupported claim. */
export function isQuestion(quote: string): boolean {
  const q = quote.trim();
  return q.endsWith("?") && !/[.!](\s|$)/.test(q.slice(0, -1));
}

/** The draft with every sentence that contains a flagged part removed. */
export function withoutSentences(draft: string, flagged: string[]): string {
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9$]+/g, " ").trim();
  const bad = flagged.map(norm).filter(Boolean);
  return draft
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => {
      const s = norm(sentence);
      return !bad.some((b) => s.includes(b) || (b.includes(s) && s.length > 12));
    })
    .join(" ")
    .trim();
}

/** The business's own data, always available to the checker: true statements from it never need a tool call to be allowed. */
export async function businessEvidence(session: Session): Promise<string[]> {
  const { ctx } = session;
  const policies = await ctx.connector.listPolicies();
  return [
    `business: ${ctx.business.name}`,
    `services in the price guide: ${ctx.services.map((s) => s.name).join("; ")}. The price guide isn't everything the business does: other work may be done (check with the team), except what its policies list as work it doesn't do. Anything already quoted or booked for a customer is work it does.`,
    ...ctx.fees.map((f) => `fee: ${f.name}, ${feeAmount(f)}, charged on top of job prices. ${f.say}`),
    ...ctx.services.map((s) => `${s.name}, the visit: ${visitFeeLine(ctx, s)}`),
    `hours: ${hoursText(ctx.business)}`,
    `service area: ${ctx.area.areas.map((a) => `${a.suburbs.join(", ")} ${a.postcode}`).join("; ")}`,
    ...policies.map((p) => `policy (${p.topic}): ${p.text}`),
    ...config(ctx).instructions.map((i) => `owner's standing instruction: ${i.text}`),
    ...config(ctx).customActions.filter((a) => a.active).map((a) => `custom action "${a.name}": ${a.nextStep}`),
    ...config(ctx).procedures.filter((p) => p.active).map((p) => `procedure "${p.name}" (when ${p.whenToUse}): ${p.steps.join("; ")}`),
  ];
}

/** What the assistant itself is and does: true by definition, so the claim checker never flags it. */
export function assistantFacts(session: Session): string[] {
  const { business: b, pack } = session.ctx;
  return [
    `The assistant is ${b.name}'s AI (automated) assistant and replies on the business's behalf.`,
    `The assistant can give price ranges from the price guide, offer visit times from the schedule, book visits after the customer confirms, check questions with ${b.staffReference} and come back to the customer, and ask a person from the team to call the customer.`,
    ...pack.prohibited.map((p) => `The assistant follows this rule: ${p.rule}`),
    `${b.name} has its own staff who do the work on site.`,
    ...(session.state.pending
      ? [`The system has set this up and is waiting for the customer's yes: ${session.state.pending.text}. Describing it, saying "we can" do it, or asking them to confirm it is true; it just isn't done until they say yes.`]
      : []),
  ];
}

const toTrace = (m: ChatMessage) =>
  m.role === "tool"
    ? { role: "tool" as const, content: m.content, toolCallId: m.tool_call_id }
    : m.role === "assistant"
      ? { role: "assistant" as const, content: m.content, ...(m.tool_calls ? { toolCalls: m.tool_calls.map((t) => ({ id: t.id, name: t.function.name, arguments: t.function.arguments })) } : {}) }
      : { role: m.role, content: m.content };

/** JSON with object keys sorted, so the same arguments in a different order count as the same call. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
