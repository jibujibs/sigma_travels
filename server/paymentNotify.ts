import type { Booking, IssueReport, LinkEmailPreview } from "../shared/booking.js";
import { buildBookingPdf } from "./bookingPdf.js";
import { sendEmail, sunnyAddresses, type Attachment, type SendResult } from "./email.js";
import { issueEmail, linkEmail, paidForSunny, receiptEmail } from "./paymentEmails.js";
import type { PaymentLinkRow } from "./supabase.js";

/** Builds and sends the Feature 1 emails. Sending never throws (sendEmail returns the reason instead). */

const logoUrl = (origin: string) => `${origin}/sigma-logo.png`;
const agentUrl = (origin: string, pnr: string) => `${origin}/?pnr=${encodeURIComponent(pnr)}`;
const payUrl = (origin: string, row: PaymentLinkRow) => `${origin}/pay/${row.token}`;

async function logoPng(origin: string): Promise<Uint8Array | null> {
  return fetch(logoUrl(origin), { signal: AbortSignal.timeout(5_000) })
    .then(async (r) => (r.ok && (r.headers.get("content-type") ?? "").includes("png") ? new Uint8Array(await r.arrayBuffer()) : null))
    .catch(() => null);
}

function customerLinkMail(row: PaymentLinkRow, b: Booking, origin: string) {
  return linkEmail(b, { amount: Number(row.amount), currency: row.currency, payBy: row.expires_at, url: payUrl(origin, row), logo: logoUrl(origin) });
}

/** What Sunny sees before pressing Send email (BR-PNR-08). */
export function previewLinkEmail(row: PaymentLinkRow, b: Booking, origin: string): LinkEmailPreview {
  const mail = customerLinkMail(row, b, origin);
  return { to: row.customer_email, cc: sunnyAddresses(), subject: mail.subject, html: mail.html, attachment: `Sigma-itinerary-${b.pnr}.pdf` };
}

/** The customer email with the itinerary PDF; Sunny gets a copy (BR-PNR-09/10/12). */
export async function sendLinkEmail(row: PaymentLinkRow, b: Booking, origin: string): Promise<SendResult> {
  const mail = customerLinkMail(row, b, origin);
  const pdf = await buildBookingPdf(b, { amount: Number(row.amount), currency: row.currency, payBy: row.expires_at, logo: await logoPng(origin) });
  const attachment: Attachment = { filename: pdf.filename, content: Buffer.from(pdf.bytes), contentType: "application/pdf" };
  return sendEmail({ ...mail, to: [row.customer_email], cc: sunnyAddresses(), replyTo: sunnyAddresses()[0], attachments: [attachment] });
}

/** To Sunny when the customer pauses the link (BR-PNR-24). */
export function sendIssueEmail(row: PaymentLinkRow, b: Booking, issue: IssueReport, origin: string): Promise<SendResult> {
  const mail = issueEmail(b, issue, { customerEmail: row.customer_email, agentUrl: agentUrl(origin, row.pnr), logo: logoUrl(origin) });
  return sendEmail({ ...mail, replyTo: row.customer_email });
}

/**
 * After a payment: "Payment received" to Sunny and a receipt to the customer (BR-PNR-25/26).
 * Called once, by whoever moved the link to paid (the update is conditional on status "sent").
 */
export async function sendPaidEmails(row: PaymentLinkRow, b: Booking, origin: string): Promise<void> {
  const common = { amount: Number(row.amount), currency: row.currency, reference: row.reference ?? row.token.slice(0, 8), logo: logoUrl(origin) };
  const [sunny, customer] = await Promise.all([
    sendEmail(paidForSunny(b, { ...common, rail: row.rail, customerEmail: row.customer_email, agentUrl: agentUrl(origin, row.pnr) })),
    sendEmail({ ...receiptEmail(b, { ...common, paidAt: row.paid_at ?? new Date().toISOString() }), to: [row.customer_email], cc: [], replyTo: sunnyAddresses()[0] }),
  ]);
  if (!sunny.ok) console.warn(`[pay] "Payment received" email for ${row.pnr} not sent: ${sunny.reason}`);
  if (!customer.ok) console.warn(`[pay] receipt for ${row.pnr} not sent: ${customer.reason}`);
}
