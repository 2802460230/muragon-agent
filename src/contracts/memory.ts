/**
 * What the assistant remembers between conversations. The database does the searching, so only the few
 * matching rows ever reach the model; cost per message stays flat however much is stored.
 * SqliteMemory implements this for the demo; a Postgres version implements the same interface in production.
 */

export type Scope = "everyone" | "customer";

export type Customer = {
  id: string;
  mobile?: string;
  email?: string;
  name?: string;
  addresses: string[];
  /** Short facts the customer has told us, e.g. "prefers text", "side gate is locked". */
  preferences: string[];
  createdAt: string;
  updatedAt: string;
};

export type KnowledgeItem = {
  id: string;
  topic: string;
  question: string;
  answer: string;
  scope: Scope;
  customerId?: string;
  /** Who taught it. Customers never teach facts: only staff and the business's own systems. */
  source: { kind: "staff" | "system"; by: string; staffRequestId?: string };
  createdAt: string;
  reviewAt: string;
  status: "active" | "retired";
  uses: number;
};

export type ConversationSummary = { conversationId: string; customerId: string; summary: string; createdAt: string };

/** What a conversation was about and how it ended, for the owner's results (tagged by a model when it goes quiet). */
export const OUTCOME_KINDS = ["new_enquiry", "existing_job", "quote_follow_up", "complaint", "emergency", "other"] as const;
export const OUTCOMES = ["booked", "changed", "quoted", "handed_over", "not_now", "info_only", "in_progress"] as const;
export const MOODS = ["happy", "neutral", "unsure", "frustrated", "angry"] as const;
export type ConversationOutcome = {
  conversationId: string;
  customerId?: string;
  kind: (typeof OUTCOME_KINDS)[number];
  outcome: (typeof OUTCOMES)[number];
  mood: (typeof MOODS)[number];
  summary: string;
  /** Started outside business hours. */
  afterHours: boolean;
  /** The quoted range of what was booked, if anything was. */
  valueLow?: number;
  valueHigh?: number;
  startedAt: string;
  updatedAt: string;
};

export type StaffRequest = {
  id: string;
  /** A question to answer, an action waiting for a person's OK, or a job for a person (a custom action). */
  kind: "question" | "approval" | "task";
  conversationId: string;
  customerId?: string;
  question: string;
  context: string;
  suggestedAnswer?: string;
  status: "open" | "answered" | "taken_over" | "expired" | "approved" | "declined" | "done";
  /** For approvals: what will happen if approved. */
  action?: ApprovalAction;
  answer?: string;
  scope?: Scope;
  answeredBy?: string;
  createdAt: string;
  answeredAt?: string;
};

/** An action held for approval: a change the customer already confirmed, or a message ready to send. */
export type ApprovalAction =
  | { type: "commit"; proposalId: string; rule?: string; conditions?: string[] }
  | { type: "send"; text: string; autonomy: string; conditions?: string[] }
  | { type: "task"; actionId: string; details: Record<string, string> };

export interface Memory {
  findCustomer(key: { mobile?: string; email?: string }): Customer | undefined;
  getCustomer(id: string): Customer | undefined;
  /** Creates or updates by mobile/email. Lists are merged, not replaced. */
  upsertCustomer(c: { mobile?: string; email?: string; name?: string; addresses?: string[]; preferences?: string[] }): Customer;
  deleteCustomer(id: string): void;

  /** Best matches for a question, for everyone or for this customer, active and not past review. */
  searchKnowledge(query: string, opts?: { customerId?: string; limit?: number }): KnowledgeItem[];
  /** Saves a staff or system answer. An answer to the same question and scope updates the existing row. */
  saveKnowledge(k: Omit<KnowledgeItem, "id" | "createdAt" | "status" | "uses" | "reviewAt"> & { reviewAt?: string }): KnowledgeItem;
  listKnowledge(opts?: { includeRetired?: boolean }): KnowledgeItem[];
  updateKnowledge(id: string, patch: Partial<Pick<KnowledgeItem, "answer" | "topic" | "scope" | "reviewAt" | "status">>): KnowledgeItem | undefined;
  markUsed(id: string): void;

  addSummary(s: Omit<ConversationSummary, "createdAt">): void;
  recentSummaries(customerId: string, limit?: number): ConversationSummary[];

  /** Records (or updates) how a conversation went. */
  saveOutcome(o: Omit<ConversationOutcome, "updatedAt">): void;
  /** Conversations that started on or after this time, newest first. */
  listOutcomes(sinceIso: string): ConversationOutcome[];

  createStaffRequest(r: Omit<StaffRequest, "id" | "status" | "createdAt" | "kind"> & { kind?: StaffRequest["kind"] }): StaffRequest;
  /** Approve or decline an approval request. The note goes back to the conversation. */
  decideStaffRequest(id: string, d: { approved: boolean; by: string; note?: string }): StaffRequest | undefined;
  /** Marks a task done. */
  completeTask(id: string, by: string): StaffRequest | undefined;
  answerStaffRequest(id: string, a: { answer: string; scope: Scope; answeredBy: string }): StaffRequest | undefined;
  takeOverStaffRequest(id: string, by: string): StaffRequest | undefined;
  expireStaffRequest(id: string): StaffRequest | undefined;
  getStaffRequest(id: string): StaffRequest | undefined;
  listStaffRequests(status?: StaffRequest["status"]): StaffRequest[];

  /** Owner settings that override the business's defaults, e.g. autonomy levels. */
  getSetting<T>(key: string): T | undefined;
  setSetting(key: string, value: unknown): void;

  close(): void;
}
