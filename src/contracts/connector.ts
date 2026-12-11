import type {
  Business,
  BusyBlock,
  Fee,
  Job,
  ConversationExample,
  OpenQuote,
  Policy,
  PricingRules,
  ServiceArea,
  ServiceItem,
  StaffMember,
  Templates,
} from "./data";

/**
 * The only way the engine reaches a business's data. A real deployment implements this
 * against the business's own systems (ServiceM8, Tradify, simPRO, Shopify, Google Calendar...).
 * Reads may be cached; writes happen only through the confirmation gate.
 */
export interface Connector {
  readonly id: string;

  getBusiness(): Promise<Business>;
  listServices(): Promise<ServiceItem[]>;
  getPricingRules(): Promise<PricingRules>;
  getServiceArea(): Promise<ServiceArea>;
  listPolicies(): Promise<Policy[]>;
  getTemplates(): Promise<Templates>;
  /** Charges on top of job prices (visit fees, hourly rates). Empty if the business has none. */
  listFees(): Promise<Fee[]>;
  listStaff(): Promise<StaffMember[]>;
  listBusy(fromLocal: string, toLocal: string): Promise<BusyBlock[]>;
  listOpenQuotes(): Promise<OpenQuote[]>;
  listExamples(): Promise<ConversationExample[]>;
  /** Quotes, booked work and finished work, with the customer's contact. */
  listJobs(): Promise<Job[]>;

  /** Called only by the gate after the customer's confirmation. Must recheck the slot atomically. */
  createBooking(booking: BookingRequest): Promise<{ ok: true; bookingId: string } | { ok: false; reason: string }>;
  /** Gate only, after confirmation (and approval if the owner asked for it). Each must recheck before writing. */
  moveVisit(visitId: string, to: VisitSlot): Promise<WriteResult>;
  cancelVisit(visitId: string): Promise<WriteResult>;
  acceptQuote(jobId: string, first: VisitSlot): Promise<WriteResult>;
  /** Notify a person: emergency, callback request or handoff. */
  notifyStaff(notice: StaffNotice): Promise<void>;
  recordOptOut(mobile: string): Promise<void>;
  isOptedOut(mobile: string): Promise<boolean>;
}

export type VisitSlot = { windowStart: string; windowEnd: string; staffId: string };
export type WriteResult = { ok: true; bookingId: string } | { ok: false; reason: string };

export type BookingRequest = {
  serviceId: string;
  windowStart: string;
  windowEnd: string;
  staffId: string;
  customer: Record<string, string | number | boolean>;
  summary: string;
};

export type StaffNotice = {
  kind: "emergency" | "callback" | "handoff";
  conversationId: string;
  summary: string;
  customer: Record<string, string | number | boolean>;
};
