import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ConversationOutcome, ConversationSummary, Customer, KnowledgeItem, Memory, Scope, StaffRequest } from "../contracts/memory";

/**
 * Memory in a single SQLite file (or ":memory:" for tests). Uses Node's built-in SQLite, so there is
 * nothing to install. Full-text search uses FTS5 with a stemming tokenizer, so "discount" finds "discounts".
 */

const SCHEMA = `
create table if not exists customers (
  id text primary key, mobile text unique, email text unique, name text,
  addresses text not null default '[]', preferences text not null default '[]',
  created_at text not null, updated_at text not null
);
create table if not exists knowledge (
  id text primary key, topic text not null, question text not null, question_key text not null, answer text not null,
  scope text not null check (scope in ('everyone','customer')), customer_id text references customers(id) on delete cascade,
  source_kind text not null check (source_kind in ('staff','system')), source_by text not null, staff_request_id text,
  created_at text not null, review_at text not null, status text not null default 'active', uses integer not null default 0
);
create unique index if not exists knowledge_key on knowledge (question_key, scope, ifnull(customer_id, ''));
create virtual table if not exists knowledge_fts using fts5 (question, answer, topic, content='knowledge', content_rowid='rowid', tokenize='porter unicode61');
create trigger if not exists knowledge_ai after insert on knowledge begin
  insert into knowledge_fts(rowid, question, answer, topic) values (new.rowid, new.question, new.answer, new.topic);
end;
create trigger if not exists knowledge_ad after delete on knowledge begin
  insert into knowledge_fts(knowledge_fts, rowid, question, answer, topic) values ('delete', old.rowid, old.question, old.answer, old.topic);
end;
create trigger if not exists knowledge_au after update on knowledge begin
  insert into knowledge_fts(knowledge_fts, rowid, question, answer, topic) values ('delete', old.rowid, old.question, old.answer, old.topic);
  insert into knowledge_fts(rowid, question, answer, topic) values (new.rowid, new.question, new.answer, new.topic);
end;
create table if not exists summaries (
  conversation_id text primary key, customer_id text not null references customers(id) on delete cascade,
  summary text not null, created_at text not null
);
create table if not exists outcomes (
  conversation_id text primary key, customer_id text, kind text not null, outcome text not null, mood text not null,
  summary text not null, after_hours integer not null default 0, value_low real, value_high real,
  started_at text not null, updated_at text not null
);
create index if not exists outcomes_started on outcomes(started_at);
create table if not exists staff_requests (
  id text primary key, conversation_id text not null, customer_id text, question text not null, context text not null,
  suggested_answer text, status text not null default 'open', answer text, scope text, answered_by text,
  created_at text not null, answered_at text
);
create table if not exists settings (key text primary key, value text not null, updated_at text not null);
`;

const STOP = new Set(["the", "and", "you", "your", "for", "are", "what", "how", "does", "with", "can", "any", "our", "about", "have", "need", "there", "this", "that", "will", "from", "into", "when", "who", "which", "much", "get", "got", "just", "like", "would", "could", "please", "hi", "hey", "is", "it", "do", "if", "a", "an", "to", "of", "in", "on", "at", "or", "i", "we", "me", "my"]);

/** Turns free text into a safe FTS query: plain words joined with OR, no operators from user input. */
export function ftsQuery(text: string): string | undefined {
  const words = [...new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length >= 2 && !STOP.has(w)))];
  return words.length ? words.map((w) => `"${w}"`).join(" OR ") : undefined;
}

/** Normalises a question so the same question asked twice updates one row instead of adding another. */
export const questionKey = (q: string) =>
  (q.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => !STOP.has(w))
    .map((w) => w.replace(/ies$/, "y").replace(/(?<=[^s])s$/, ""))
    .sort()
    .join(" ");

const DAY = 86_400_000;

type Row = Record<string, unknown>;

export class SqliteMemory implements Memory {
  private db: DatabaseSync;

  constructor(
    path: string,
    private opts: { now?: () => Date; reviewAfterDays?: number } = {},
  ) {
    this.db = new DatabaseSync(path);
    // busy_timeout: with several server replicas sharing this file, wait for another writer instead of failing.
    this.db.exec("pragma foreign_keys = on; pragma journal_mode = wal; pragma busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    // Databases from before approvals existed.
    const cols = (this.db.prepare("pragma table_info(staff_requests)").all() as Row[]).map((c) => String(c.name));
    if (!cols.includes("kind")) this.db.exec("alter table staff_requests add column kind text not null default 'question'; alter table staff_requests add column action text;");
  }

  private now = () => (this.opts.now ?? (() => new Date()))().toISOString();

  // ---------- customers ----------

  private toCustomer = (r: Row | undefined): Customer | undefined =>
    r && {
      id: String(r.id),
      ...(r.mobile ? { mobile: String(r.mobile) } : {}),
      ...(r.email ? { email: String(r.email) } : {}),
      ...(r.name ? { name: String(r.name) } : {}),
      addresses: JSON.parse(String(r.addresses)),
      preferences: JSON.parse(String(r.preferences)),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };

  findCustomer(key: { mobile?: string; email?: string }) {
    const mobile = normMobile(key.mobile);
    const email = key.email?.trim().toLowerCase();
    if (mobile) {
      const c = this.toCustomer(this.db.prepare("select * from customers where mobile = ?").get(mobile) as Row | undefined);
      if (c) return c;
    }
    if (email) return this.toCustomer(this.db.prepare("select * from customers where email = ?").get(email) as Row | undefined);
    return undefined;
  }

  getCustomer(id: string) {
    return this.toCustomer(this.db.prepare("select * from customers where id = ?").get(id) as Row | undefined);
  }

  upsertCustomer(c: { mobile?: string; email?: string; name?: string; addresses?: string[]; preferences?: string[] }): Customer {
    const mobile = normMobile(c.mobile);
    const email = c.email?.trim().toLowerCase() || undefined;
    if (!mobile && !email) throw new Error("A customer needs a mobile or an email");
    const existing = this.findCustomer({ mobile, email });
    const t = this.now();
    if (!existing) {
      const id = `cust-${randomUUID().slice(0, 8)}`;
      this.db
        .prepare("insert into customers (id, mobile, email, name, addresses, preferences, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, mobile ?? null, email ?? null, c.name ?? null, JSON.stringify(dedupe(c.addresses ?? [])), JSON.stringify(dedupe(c.preferences ?? [])), t, t);
      return this.getCustomer(id)!;
    }
    const merged = {
      mobile: existing.mobile ?? mobile,
      email: existing.email ?? email,
      name: c.name ?? existing.name,
      addresses: dedupe([...existing.addresses, ...(c.addresses ?? [])]).slice(-5),
      preferences: dedupe([...existing.preferences, ...(c.preferences ?? [])]).slice(-15),
    };
    this.db
      .prepare("update customers set mobile = ?, email = ?, name = ?, addresses = ?, preferences = ?, updated_at = ? where id = ?")
      .run(merged.mobile ?? null, merged.email ?? null, merged.name ?? null, JSON.stringify(merged.addresses), JSON.stringify(merged.preferences), t, existing.id);
    return this.getCustomer(existing.id)!;
  }

  deleteCustomer(id: string) {
    this.db.prepare("delete from customers where id = ?").run(id);
    this.db.prepare("update staff_requests set customer_id = null where customer_id = ?").run(id);
  }

  // ---------- knowledge ----------

  private toKnowledge = (r: Row): KnowledgeItem => ({
    id: String(r.id),
    topic: String(r.topic),
    question: String(r.question),
    answer: String(r.answer),
    scope: r.scope as Scope,
    ...(r.customer_id ? { customerId: String(r.customer_id) } : {}),
    source: { kind: r.source_kind as "staff" | "system", by: String(r.source_by), ...(r.staff_request_id ? { staffRequestId: String(r.staff_request_id) } : {}) },
    createdAt: String(r.created_at),
    reviewAt: String(r.review_at),
    status: r.status as KnowledgeItem["status"],
    uses: Number(r.uses),
  });

  searchKnowledge(query: string, opts: { customerId?: string; limit?: number } = {}) {
    const q = ftsQuery(query);
    if (!q) return [];
    const rows = this.db
      .prepare(
        `select k.* from knowledge_fts f join knowledge k on k.rowid = f.rowid
         where knowledge_fts match ? and k.status = 'active' and k.review_at > ?
           and (k.scope = 'everyone' or (k.scope = 'customer' and k.customer_id = ?))
         order by bm25(knowledge_fts, 3.0, 1.0, 1.0) limit ?`,
      )
      .all(q, this.now(), opts.customerId ?? "", opts.limit ?? 5) as Row[];
    return rows.map(this.toKnowledge);
  }

  saveKnowledge(k: Omit<KnowledgeItem, "id" | "createdAt" | "status" | "uses" | "reviewAt"> & { reviewAt?: string }) {
    if (k.scope === "customer" && !k.customerId) throw new Error("A customer-only answer needs a customer");
    const key = questionKey(k.question);
    const t = this.now();
    const reviewAt = k.reviewAt ?? new Date(Date.parse(t) + (this.opts.reviewAfterDays ?? 180) * DAY).toISOString();
    const existing = this.db
      .prepare("select * from knowledge where question_key = ? and scope = ? and ifnull(customer_id, '') = ?")
      .get(key, k.scope, k.customerId ?? "") as Row | undefined;
    if (existing) {
      this.db
        .prepare("update knowledge set answer = ?, topic = ?, question = ?, source_kind = ?, source_by = ?, staff_request_id = ?, review_at = ?, status = 'active' where id = ?")
        .run(k.answer, k.topic, k.question, k.source.kind, k.source.by, k.source.staffRequestId ?? null, reviewAt, String(existing.id));
      return this.toKnowledge(this.db.prepare("select * from knowledge where id = ?").get(String(existing.id)) as Row);
    }
    const id = `know-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `insert into knowledge (id, topic, question, question_key, answer, scope, customer_id, source_kind, source_by, staff_request_id, created_at, review_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, k.topic, k.question, key, k.answer, k.scope, k.customerId ?? null, k.source.kind, k.source.by, k.source.staffRequestId ?? null, t, reviewAt);
    return this.toKnowledge(this.db.prepare("select * from knowledge where id = ?").get(id) as Row);
  }

  listKnowledge(opts: { includeRetired?: boolean } = {}) {
    const rows = this.db.prepare(`select * from knowledge ${opts.includeRetired ? "" : "where status = 'active'"} order by created_at desc`).all() as Row[];
    return rows.map(this.toKnowledge);
  }

  updateKnowledge(id: string, patch: Partial<Pick<KnowledgeItem, "answer" | "topic" | "scope" | "reviewAt" | "status">>) {
    const cur = this.db.prepare("select * from knowledge where id = ?").get(id) as Row | undefined;
    if (!cur) return undefined;
    this.db
      .prepare("update knowledge set answer = ?, topic = ?, scope = ?, review_at = ?, status = ? where id = ?")
      .run(patch.answer ?? String(cur.answer), patch.topic ?? String(cur.topic), patch.scope ?? String(cur.scope), patch.reviewAt ?? String(cur.review_at), patch.status ?? String(cur.status), id);
    return this.toKnowledge(this.db.prepare("select * from knowledge where id = ?").get(id) as Row);
  }

  markUsed(id: string) {
    this.db.prepare("update knowledge set uses = uses + 1 where id = ?").run(id);
  }

  // ---------- summaries ----------

  addSummary(s: Omit<ConversationSummary, "createdAt">) {
    this.db
      .prepare("insert into summaries (conversation_id, customer_id, summary, created_at) values (?, ?, ?, ?) on conflict(conversation_id) do update set summary = excluded.summary")
      .run(s.conversationId, s.customerId, s.summary.slice(0, 600), this.now());
  }

  saveOutcome(o: Omit<ConversationOutcome, "updatedAt">) {
    this.db
      .prepare(
        `insert into outcomes (conversation_id, customer_id, kind, outcome, mood, summary, after_hours, value_low, value_high, started_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(conversation_id) do update set customer_id = excluded.customer_id, kind = excluded.kind, outcome = excluded.outcome,
           mood = excluded.mood, summary = excluded.summary, value_low = excluded.value_low, value_high = excluded.value_high, updated_at = excluded.updated_at`,
      )
      .run(o.conversationId, o.customerId ?? null, o.kind, o.outcome, o.mood, o.summary.slice(0, 600), o.afterHours ? 1 : 0, o.valueLow ?? null, o.valueHigh ?? null, o.startedAt, this.now());
  }

  listOutcomes(sinceIso: string): ConversationOutcome[] {
    const rows = this.db.prepare("select * from outcomes where started_at >= ? order by started_at desc limit 500").all(sinceIso) as Row[];
    return rows.map((r) => ({
      conversationId: String(r.conversation_id),
      ...(r.customer_id ? { customerId: String(r.customer_id) } : {}),
      kind: String(r.kind) as ConversationOutcome["kind"],
      outcome: String(r.outcome) as ConversationOutcome["outcome"],
      mood: String(r.mood) as ConversationOutcome["mood"],
      summary: String(r.summary),
      afterHours: Number(r.after_hours) === 1,
      ...(r.value_low != null ? { valueLow: Number(r.value_low) } : {}),
      ...(r.value_high != null ? { valueHigh: Number(r.value_high) } : {}),
      startedAt: String(r.started_at),
      updatedAt: String(r.updated_at),
    }));
  }

  recentSummaries(customerId: string, limit = 3) {
    const rows = this.db.prepare("select * from summaries where customer_id = ? order by created_at desc limit ?").all(customerId, limit) as Row[];
    return rows.map((r) => ({ conversationId: String(r.conversation_id), customerId: String(r.customer_id), summary: String(r.summary), createdAt: String(r.created_at) }));
  }

  // ---------- staff requests ----------

  private toRequest = (r: Row | undefined): StaffRequest | undefined =>
    r && {
      id: String(r.id),
      kind: (r.kind ?? "question") as StaffRequest["kind"],
      conversationId: String(r.conversation_id),
      ...(r.customer_id ? { customerId: String(r.customer_id) } : {}),
      question: String(r.question),
      context: String(r.context),
      ...(r.suggested_answer ? { suggestedAnswer: String(r.suggested_answer) } : {}),
      status: r.status as StaffRequest["status"],
      ...(r.action ? { action: JSON.parse(String(r.action)) } : {}),
      ...(r.answer ? { answer: String(r.answer) } : {}),
      ...(r.scope ? { scope: r.scope as Scope } : {}),
      ...(r.answered_by ? { answeredBy: String(r.answered_by) } : {}),
      createdAt: String(r.created_at),
      ...(r.answered_at ? { answeredAt: String(r.answered_at) } : {}),
    };

  createStaffRequest(r: Omit<StaffRequest, "id" | "status" | "createdAt" | "kind"> & { kind?: StaffRequest["kind"] }) {
    const kind = r.kind ?? "question";
    const id = `${kind === "approval" ? "ok" : kind === "task" ? "task" : "ask"}-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare("insert into staff_requests (id, kind, conversation_id, customer_id, question, context, suggested_answer, action, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, kind, r.conversationId, r.customerId ?? null, r.question, r.context, r.suggestedAnswer ?? null, r.action ? JSON.stringify(r.action) : null, this.now());
    return this.getStaffRequest(id)!;
  }

  decideStaffRequest(id: string, d: { approved: boolean; by: string; note?: string }) {
    const res = this.db
      .prepare("update staff_requests set status = ?, answer = ?, answered_by = ?, answered_at = ? where id = ? and status = 'open' and kind = 'approval'")
      .run(d.approved ? "approved" : "declined", d.note ?? null, d.by, this.now(), id);
    return Number(res.changes) ? this.getStaffRequest(id) : undefined;
  }

  completeTask(id: string, by: string) {
    const res = this.db.prepare("update staff_requests set status = 'done', answered_by = ?, answered_at = ? where id = ? and status = 'open' and kind = 'task'").run(by, this.now(), id);
    return Number(res.changes) ? this.getStaffRequest(id) : undefined;
  }

  getSetting<T>(key: string): T | undefined {
    const r = this.db.prepare("select value from settings where key = ?").get(key) as Row | undefined;
    return r ? (JSON.parse(String(r.value)) as T) : undefined;
  }

  setSetting(key: string, value: unknown) {
    this.db
      .prepare("insert into settings (key, value, updated_at) values (?, ?, ?) on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at")
      .run(key, JSON.stringify(value), this.now());
  }

  answerStaffRequest(id: string, a: { answer: string; scope: Scope; answeredBy: string }) {
    const res = this.db
      .prepare("update staff_requests set status = 'answered', answer = ?, scope = ?, answered_by = ?, answered_at = ? where id = ? and status = 'open'")
      .run(a.answer, a.scope, a.answeredBy, this.now(), id);
    return Number(res.changes) ? this.getStaffRequest(id) : undefined;
  }

  takeOverStaffRequest(id: string, by: string) {
    const res = this.db.prepare("update staff_requests set status = 'taken_over', answered_by = ?, answered_at = ? where id = ? and status = 'open'").run(by, this.now(), id);
    return Number(res.changes) ? this.getStaffRequest(id) : undefined;
  }

  expireStaffRequest(id: string) {
    const res = this.db.prepare("update staff_requests set status = 'expired', answered_at = ? where id = ? and status = 'open'").run(this.now(), id);
    return Number(res.changes) ? this.getStaffRequest(id) : undefined;
  }

  getStaffRequest(id: string) {
    return this.toRequest(this.db.prepare("select * from staff_requests where id = ?").get(id) as Row | undefined);
  }

  listStaffRequests(status?: StaffRequest["status"]) {
    const rows = (status
      ? this.db.prepare("select * from staff_requests where status = ? order by created_at desc").all(status)
      : this.db.prepare("select * from staff_requests order by created_at desc").all()) as Row[];
    return rows.map((r) => this.toRequest(r)!);
  }

  close() {
    this.db.close();
  }
}

/** Australian mobiles in one format, so "0491 570 156" and "+61491570156" match. */
export function normMobile(m?: string): string | undefined {
  if (!m) return undefined;
  let d = m.replace(/[^\d+]/g, "");
  if (d.startsWith("+61")) d = `0${d.slice(3)}`;
  else if (d.startsWith("61") && d.length === 11) d = `0${d.slice(2)}`;
  return d.length >= 8 ? d : undefined;
}

const dedupe = (xs: string[]) => [...new Map(xs.map((x) => [x.trim().toLowerCase(), x.trim()])).values()].filter(Boolean);
