import type { Condition } from "./config";
import type { TraceEvent } from "../contracts/trace";

export type FieldValue = string | number | boolean;

export type Proposal = {
  id: string;
  /** What the yes will do. Missing means a new booking. */
  kind?: "book" | "reschedule" | "cancel" | "quote";
  /** reschedule/cancel: the visit being changed. */
  visitId?: string;
  /** quote: the quote being accepted. */
  jobId?: string;
  /** quote: deposit due before work starts. */
  deposit?: number;
  /** Risk conditions that applied when it was proposed (inside notice, over the approval amount...). */
  conditions?: Condition[];
  hash: string;
  serviceId: string;
  windowStart: string;
  windowEnd: string;
  staffId: string;
  text: string;
  address: string;
  label: string;
  customer: Record<string, FieldValue>;
  createdAt: string; // local time
  afterCustomerMessage: number; // index of the last customer message before the proposal
  /** The engine already asked once more after an unclear reply ("okay"). */
  reasked?: boolean;
};

export type ConversationState = {
  id: string;
  channel: "web" | "sms";
  fields: Record<string, FieldValue>;
  pending?: Proposal;
  bookings: { bookingId: string; serviceId: string; windowStart: string }[];
  emergency: boolean;
  /** Hazards the on-call person has been alerted about in this conversation. */
  hazards: string[];
  /** What the reader and the narrow checks made of the latest customer message (v2). */
  lastTurn?: {
    read?: import("./reader").TurnRead;
    hazard?: import("./guards").HazardVerdict;
    input?: import("./guards").InputVerdict;
    /** What the code did with the details the reader found: saved (empty field, written in the message, valid), or left for the agent. */
    facts?: { saved: string[]; differs: { id: string; had: string; said: string }[]; unsure: { id: string; value: string; why: string }[] };
  };
  /** v2: threads the conversation has opened (new job, existing booking, complaint), by the customer message that opened them. */
  threads?: import("./stages").OpenThreads;
  /** v2: find_windows has offered times in this conversation. */
  timesOffered?: boolean;
  /** v2: how many messages we'd sent when times were last found (so the stage can say they're from an earlier message). */
  timesOfferedAt?: number;
  /** What started this conversation and anything the engine knows about it that the customer didn't say here. */
  background: string[];
  optedOut: boolean;
  handoff: boolean;
  callback: boolean;
  /** The customer record in memory, once we know their mobile or email. */
  customerId?: string;
  /** The customer was already on file when this conversation linked to them. */
  customerReturning?: boolean;
  /** Staff requests waiting for an answer. */
  openAsks: string[];
  /** Actions waiting for a person's OK: a confirmed change, or a message ready to send. */
  held: { requestId: string; proposal?: Proposal; messageId?: string; text?: string; source?: "model" | "engine" }[];
  /** The mobile came from the channel itself (the customer texted or was texted), not typed into a chat. */
  contactVerified: boolean;
  /** A person from the business is talking to the customer; the assistant stays quiet. */
  takenOver: boolean;
  customerMessages: number;
  agentMessages: number;
  /** The latest price worked out, so a confirmation can say what it's for ("8 items, $600 to $880"). */
  lastEstimate?: { serviceId: string; basedOn: Record<string, FieldValue>; low: number; high: number };
  /** We've pointed out their open quote once; asking for a new booking again means it really is new work. */
  openQuoteNoted?: boolean;
  /** Customer messages in a row that moved nothing forward (time-wasters). */
  idleTurns: number;
  /** Stopped replying until they say something about the business. */
  quiet: boolean;
  /** Replies are kept short and unchecked by the second model: the conversation is going nowhere. */
  lowEffort: boolean;
  /** Customer messages on the business's current day, for the daily limit. */
  day?: string;
  dayMessages: number;
  /** Start times of visits the customer already has (from their records), so replies may describe them. */
  knownVisits: string[];
  /** End time and job for each known visit (by start), so the record can describe them in full. */
  visitDetails?: Record<string, { end: string; job: string }>;
  /** Facts returned by tools this conversation, used by the output checker. */
  facts: { amounts: Set<number>; windows: Set<string>; texts: string[]; evidence: string[] };
};

export const newState = (id: string, channel: "web" | "sms"): ConversationState => ({
  id,
  channel,
  fields: {},
  bookings: [],
  emergency: false,
  hazards: [],
  background: [],
  optedOut: false,
  handoff: false,
  callback: false,
  openAsks: [],
  held: [],
  contactVerified: false,
  takenOver: false,
  customerMessages: 0,
  agentMessages: 0,
  idleTurns: 0,
  quiet: false,
  lowEffort: false,
  dayMessages: 0,
  knownVisits: [],
  facts: { amounts: new Set(), windows: new Set(), texts: [], evidence: [] },
});

/** Trace events without the bookkeeping fields, which the trace log adds. */
export type Emit = (e: DistributiveOmit<TraceEvent, "conversationId" | "seq" | "ts">) => void;
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
