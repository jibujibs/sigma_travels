import { z } from "zod";
import { handle, HttpError, json, parseBody } from "../server/http.js";
import { effectiveStatus, originOf, toPayView } from "../server/payments.js";
import { sendIssueEmail, sendPaidEmails } from "../server/paymentNotify.js";
import { ISSUE_KINDS, type IssueKind, type IssueReport } from "../shared/booking.js";
import { getBooking } from "../server/sabre.js";
import { createCheckout, getCheckout, stripeReady } from "../server/stripe.js";
import { syncPaymentToSabre } from "../server/sabre-sync.js";
import { paymentLinkByToken, updatePaymentLink, type PaymentLinkRow } from "../server/supabase.js";

/**
 * The customer's payment page (public: the secret token in the link is the key).
 * GET  /api/pay?token=…                         → what the customer reviews
 * POST /api/pay { token, action: "checkout" }    → Stripe Checkout URL
 * POST /api/pay { token, action: "confirm", sessionId } → after Stripe, record the payment
 * POST /api/pay { token, action: "demo-pay", last4 }    → demo card page (Sabre rail / no Stripe key)
 * POST /api/pay { token, action: "report", kind, message } → "Something is wrong": pauses the link, tells Sunny
 */

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{24,64}$/, "This payment link isn't valid.");

async function load(token: string): Promise<{ row: PaymentLinkRow; view: ReturnType<typeof toPayView> }> {
  const row = await paymentLinkByToken(token);
  if (!row) throw new HttpError(404, "This payment link isn't valid. Ask your travel agent for a new one.");
  const { booking } = await getBooking(row.pnr);
  return { row, view: toPayView(row, booking, stripeReady()) };
}

function mustBeOpen(row: PaymentLinkRow): void {
  const s = effectiveStatus(row);
  if (s === "paid") throw new HttpError(409, "This booking is already paid.");
  if (s === "expired") throw new HttpError(410, "This payment link has expired. Ask your travel agent for a new one.");
  if (s === "paused") throw new HttpError(409, "You reported a problem with this booking, so payment is paused. Sunny will send you a new link.");
}

/** After the link moved to paid (once): write it to Sabre, then email Sunny and the customer. */
async function afterPaid(paid: PaymentLinkRow, request: Request): Promise<void> {
  await syncPaymentToSabre(paid); // write the payment into the Sabre PNR so the agent can ticket
  try {
    const { booking } = await getBooking(paid.pnr);
    await sendPaidEmails(paid, booking, originOf(request));
  } catch (e) {
    console.warn(`[pay] payment emails for ${paid.pnr} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export const GET = handle(async (request) => {
  const token = tokenSchema.parse(new URL(request.url).searchParams.get("token"));
  return json((await load(token)).view);
});

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("checkout"), token: tokenSchema }),
  z.object({ action: z.literal("confirm"), token: tokenSchema, sessionId: z.string().regex(/^cs_[A-Za-z0-9_]+$/) }),
  z.object({ action: z.literal("demo-pay"), token: tokenSchema, last4: z.string().regex(/^\d{4}$/) }),
  z.object({
    action: z.literal("report"), token: tokenSchema,
    kind: z.enum(Object.keys(ISSUE_KINDS) as [IssueKind, ...IssueKind[]]),
    message: z.string().trim().min(3, "Tell Sunny what should be changed.").max(1000, "Please keep it under 1000 characters."),
  }),
]);

export const POST = handle(async (request) => {
  const body = await parseBody(request, bodySchema);
  const { row, view } = await load(body.token);

  if (body.action === "checkout") {
    mustBeOpen(row);
    if (!view.stripe) throw new HttpError(400, "This link uses the demo card page, not Stripe.");
    const s = await createCheckout({
      token: row.token, pnr: row.pnr, amount: Number(row.amount), currency: row.currency, email: row.customer_email,
      description: view.segments.map((x) => `${x.flight} ${x.from}-${x.to} ${x.depart.slice(0, 10)}`).join(" · "),
      origin: originOf(request), expiresAt: new Date(row.expires_at),
    });
    await updatePaymentLink(row.token, { stripe_session_id: s.id });
    return json({ url: s.url });
  }

  if (body.action === "confirm") {
    if (effectiveStatus(row) === "paid") return json(view);
    const s = await getCheckout(body.sessionId);
    if (s.metadata?.token !== row.token) throw new HttpError(400, "This payment doesn't belong to this link.");
    if (s.payment_status !== "paid") return json(view); // not paid (yet): the page keeps the Pay button
    const paid = await updatePaymentLink(row.token, { status: "paid", reference: s.payment_intent ?? s.id, paid_at: new Date().toISOString(), stripe_session_id: s.id }, "sent");
    if (!paid) console.warn(`[pay] ${row.pnr} was already marked paid`);
    else await afterPaid(paid, request);
    return json((await load(row.token)).view);
  }

  if (body.action === "report") {
    // BR-PNR-21..24: the customer tells Sunny instead of paying; the link can't be paid until a new one is made.
    mustBeOpen(row);
    const issue: IssueReport = { kind: body.kind, message: body.message, at: new Date().toISOString() };
    let paused: PaymentLinkRow | null;
    try {
      paused = await updatePaymentLink(row.token, { paused_at: issue.at, issue }, "sent");
    } catch {
      throw new HttpError(503, "We couldn't save your message. Please call Sunny on 214 221 3300.");
    }
    if (!paused) throw new HttpError(409, "This link can no longer be changed. Please refresh the page.");
    const { booking } = await getBooking(row.pnr);
    const mail = await sendIssueEmail(paused, booking, issue, originOf(request));
    if (!mail.ok) console.warn(`[pay] issue email for ${row.pnr} not sent: ${mail.reason}`); // Sunny still sees it on the Agent desk
    return json(toPayView(paused, booking, stripeReady()));
  }

  // demo-pay: only when this link doesn't go through Stripe. No card data is sent here, only the last 4 digits.
  mustBeOpen(row);
  if (view.stripe) throw new HttpError(400, "This link is paid on Stripe's page.");
  const ref = `DEMO-${row.rail.toUpperCase()}-${Date.now().toString(36).toUpperCase()}-${body.last4}`;
  const paid = await updatePaymentLink(row.token, { status: "paid", reference: ref, paid_at: new Date().toISOString() }, "sent");
  if (paid) await afterPaid(paid, request);
  return json((await load(row.token)).view);
});
