import { z } from "zod";
import { requireUser } from "../server/auth.js";
import { canEmailAnyone } from "../server/email.js";
import { handle, HttpError, json, parseBody } from "../server/http.js";
import { effectiveStatus, localToDate, newToken, originOf, toPaymentLink } from "../server/payments.js";
import { previewLinkEmail, sendLinkEmail } from "../server/paymentNotify.js";
import { getBooking } from "../server/sabre.js";
import { createPaymentLink, latestPaymentLink, updatePaymentLink, type PaymentLinkRow } from "../server/supabase.js";

const pnrSchema = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{6}$/, "Invalid PNR");

const createSchema = z.object({
  action: z.literal("create").optional(),
  pnr: pnrSchema,
  rail: z.enum(["stripe", "sabre"]),
  email: z.string().trim().email("Enter the customer's email address"),
});
const sendSchema = z.object({ action: z.literal("send"), pnr: pnrSchema });

/** The PNR's current link, which must still be payable for its email to be previewed or sent. */
async function openLink(pnr: string): Promise<PaymentLinkRow> {
  const row = await latestPaymentLink(pnr);
  if (!row) throw new HttpError(404, `No payment link for ${pnr} yet. Create one first.`);
  const s = effectiveStatus(row);
  if (s !== "sent") throw new HttpError(409, s === "paid" ? `${pnr} is already paid.` : s === "paused" ? `The customer reported a problem with ${pnr}. Make a new link after fixing it in Sabre.` : `The link for ${pnr} has expired. Make a new one.`);
  return row;
}

/**
 * GET /api/paylink?pnr=SGM7QX → the customer email exactly as it will go (BR-PNR-08). Agents only.
 */
export const GET = handle(async (request) => {
  await requireUser(request);
  const pnr = pnrSchema.parse(new URL(request.url).searchParams.get("pnr") ?? "");
  const row = await openLink(pnr);
  const { booking } = await getBooking(pnr);
  return json({ preview: previewLinkEmail(row, booking, originOf(request)), canEmail: canEmailAnyone() });
});

/**
 * POST /api/paylink { pnr, rail, email }     → a secure payment link for the customer (not emailed yet). Agents only.
 * POST /api/paylink { action: "send", pnr }  → email it, with the itinerary PDF; Sunny gets a copy (BR-PNR-09).
 * The amount always comes from the booking on the server, never from the browser.
 */
export const POST = handle(async (request) => {
  const agent = await requireUser(request);
  const body = await parseBody(request, z.union([sendSchema, createSchema]));
  const origin = originOf(request);

  if (body.action === "send") {
    if (!canEmailAnyone()) throw new HttpError(503, "Emailing customers needs Gmail: add GMAIL_USER and GMAIL_APP_PASSWORD in Vercel (and .env.local), then redeploy.");
    const row = await openLink(body.pnr);
    const { booking } = await getBooking(body.pnr);
    const sent = await sendLinkEmail(row, booking, origin);
    if (!sent.ok) throw new HttpError(502, `The email wasn't sent. ${sent.reason}`);
    let saved: PaymentLinkRow = row;
    try {
      saved = (await updatePaymentLink(row.token, { emailed_at: new Date().toISOString() })) ?? row;
    } catch (e) {
      // The email went; only the "sent at" time couldn't be kept (supabase/payment_links_br5.sql not run yet).
      console.warn(`[paylink] emailed_at not saved for ${row.pnr}: ${e instanceof Error ? e.message : String(e)}`);
      saved = { ...row, emailed_at: new Date().toISOString() };
    }
    return json({ payment: toPaymentLink(saved, origin) });
  }

  const { pnr, rail, email } = body;
  const { booking } = await getBooking(pnr);
  if (booking.paidInSabre) throw new HttpError(409, `PNR ${pnr} is already paid in Sabre. No payment link is needed.`);
  const last = await latestPaymentLink(pnr);
  if (last && effectiveStatus(last) === "paid") throw new HttpError(409, `PNR ${pnr} has already been paid (${last.reference}).`);

  const deadline = localToDate(booking.ticketingDeadline).getTime();
  if (deadline <= Date.now()) throw new HttpError(409, `The ticketing deadline for ${pnr} has passed. Re-price the booking in Sabre first.`);
  // The link works for 3 days, and never past the ticketing deadline.
  const expires = new Date(Math.min(deadline, Date.now() + 3 * 864e5));

  const row = await createPaymentLink({
    token: newToken(),
    pnr,
    rail,
    amount: booking.fare.total,
    currency: booking.fare.currency,
    customer_email: email.toLowerCase(),
    agent_email: agent.email,
    expires_at: expires.toISOString(),
  });
  return json({ payment: toPaymentLink(row, origin) });
});
