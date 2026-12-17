/** A booking (PNR) as read from Sabre, in the shape the agent and customer pages use. */

export interface Passenger {
  name: string;           // "SURNAME/GIVEN MR" style, as in Sabre
  type: "ADT" | "CHD" | "INF";
  passport?: string;      // last digits only, shown masked
}

export interface Segment {
  airline: string;        // "Emirates"
  flight: string;         // "EK 531"
  from: string;           // "COK"
  fromCity: string;       // "Kochi"
  to: string;
  toCity: string;
  depart: string;         // "2026-11-20T04:25" local time at departure
  arrive: string;         // local time at arrival
  cabin: string;          // "Economy (Y)"
  status: string;         // "HK" = confirmed
  baggage: string;        // "30 kg"
}

export interface Fare {
  currency: string;       // "INR"
  base: number;           // whole group, in currency units
  taxes: number;
  total: number;
}

export interface Booking {
  pnr: string;
  createdAt: string;      // when the agent created it in Sabre
  passengers: Passenger[];
  segments: Segment[];
  fare: Fare;
  ticketingDeadline: string; // "2026-10-30T23:59"
  contact: { email: string; phone: string };
  fareRules: string;      // one line: change / refund rules
  paidInSabre: boolean;   // already paid before reaching us (form of payment on the PNR)
}

export type PayRail = "stripe" | "sabre";
/** paused = the customer pressed "Something is wrong": the link can't be paid until Sunny sends a new one. */
export type LinkStatus = "sent" | "paid" | "expired" | "paused";

/** What the customer can report from the payment page instead of paying (BR-PNR-21/22). */
export const ISSUE_KINDS = {
  name: "Passenger name",
  flight: "Flight or date",
  amount: "Amount",
  contact: "Email or phone",
  other: "Something else",
} as const;
export type IssueKind = keyof typeof ISSUE_KINDS;

export interface IssueReport {
  kind: IssueKind;
  message: string;        // the correction, in the customer's words
  at: string;             // ISO time
}

/** One booking found by passenger name or phone on the agent page (BR-PNR-03). */
export interface PnrHit {
  pnr: string;
  passengers: string[];   // Sabre names
  route: string;          // "COK → DXB → COK"
  depart: string;         // first flight, local time
  phone: string;
  paidInSabre: boolean;
}

/** A payment link the customer paused, waiting for Sunny (Agent → Sabre payments). */
export interface OpenIssue {
  pnr: string;
  customerEmail: string;
  amount: number;
  currency: string;
  issue: IssueReport;
}

/** The email to the customer, as Sunny sees it before pressing Send email (BR-PNR-08). */
export interface LinkEmailPreview {
  to: string;
  cc: string[];
  subject: string;
  html: string;
  attachment: string;     // PDF file name
}

/** A ticket issued in Sabre for one passenger. */
export interface Ticket {
  passenger: string;      // "BIJU/AISWARYA MS"
  number: string;         // 13 digits: airline code + serial, e.g. "1762401234567"
}

/** Whether the payment has been written into the Sabre PNR, so the agent can ticket. */
export interface SabreRecord {
  status: "recorded" | "failed";
  mode: "demo" | "live";
  remark?: string;        // the remark text written to the PNR
  recordedAt?: string;
  error?: string;
}

export interface PaymentLink {
  pnr: string;
  rail: PayRail;
  status: LinkStatus;
  amount: number;
  currency: string;
  customerEmail: string;
  url: string;
  reference?: string;     // Stripe payment id or demo reference once paid
  paidAt?: string;
  createdAt: string;
  sabre?: SabreRecord;    // set once the payment has been (or failed to be) written to the Sabre PNR
  tickets?: Ticket[];     // set once tickets are issued
  ticketedAt?: string;
  expiresAt: string;      // the pay-by time (ISO)
  emailedAt?: string;     // when Sunny pressed Send email
  issue?: IssueReport;    // set when the customer reported a mistake (status "paused")
}

/** What the agent page gets for a PNR. */
export interface PnrResponse {
  booking: Booking;
  source: "sabre" | "sample";
  payment: PaymentLink | null; // latest payment link for this PNR, if any
  stripeReady: boolean;        // a Stripe test/live key is set on the server
  sabreMode: "live" | "sample"; // sample = Sabre calls are simulated (no credentials yet)
}

/** What the public customer page gets: no agent-only details. */
export interface PayView {
  pnr: string;
  passengers: { name: string; type: Passenger["type"] }[];
  segments: Segment[];
  fare: Fare;
  rail: PayRail;
  status: LinkStatus;
  reference?: string;
  paidAt?: string;
  stripe: boolean;             // true = pays on Stripe's page; false = demo card page
  payBy: string;               // when the link stops working (ISO)
  fareRules: string;           // change and refund rules (BR-PNR-17)
  contact: { email: string; phone: string }; // the customer's own contact details, to check (BR-PNR-18)
  issue?: IssueReport;         // what the customer reported, when paused
}

/** What "Manage my booking" (Customer tab) shows after a PNR + email match. No passport digits or contact details. */
export interface ManageView {
  pnr: string;
  passengers: { name: string; type: Passenger["type"] }[];
  segments: Segment[];
  fare: Fare;
  ticketingDeadline: string;
  /** due = not paid yet; paid = paid through our payment link; paid_in_sabre = already paid at the agency. */
  status: "due" | "paid" | "paid_in_sabre";
  /** An open payment link the customer can pay now (absent when none was sent, or it expired). */
  payUrl?: string;
  payment?: { rail: PayRail; reference?: string; paidAt?: string };
  tickets?: Ticket[];
}
