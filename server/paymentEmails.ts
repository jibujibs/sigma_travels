import { ISSUE_KINDS, type Booking, type IssueReport } from "../shared/booking.js";
import { amountText, firstName, isoDay, longDay, time } from "../shared/bookingFormat.js";
import { C, esc, font, shell } from "./chooseEmail.js";
import { SIGMA } from "./customerEmail.js";

/**
 * Emails for Feature 1, "Pay for an existing PNR":
 *   linkEmail       → customer: short itinerary + "Review and pay" (+ PDF attached by the caller)  BR-PNR-10..14
 *   issueEmail      → Sunny: the customer pressed "Something is wrong"                              BR-PNR-24
 *   paidForSunny    → Sunny: "Payment received", issue the ticket                                   BR-PNR-25
 *   receiptEmail    → customer: payment receipt                                                     BR-PNR-26
 * Never a passport number, never a checklist. Inline styles, for email apps.
 */

export interface MailParts { subject: string; html: string; text: string }

const P = (s: string, extra = "") => `<p style="margin:0 0 12px${extra}">${s}</p>`;
const tel = `<a href="tel:+12142213300" style="color:${C.coral};font-weight:bold;text-decoration:none">${SIGMA.phone}</a>`;
const button = (href: string, label: string) =>
  `<a href="${esc(href)}" style="display:inline-block;background:${C.coral};color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px;padding:12px 22px;border-radius:9px">${esc(label)}</a>`;
const lead = (b: Booking) => firstName(b.passengers[0]?.name ?? "") || "there";
const route = (b: Booking) => [b.segments[0]?.from, ...b.segments.map((s) => s.to)].filter(Boolean).join(" → ");

/** The short itinerary: reference, flights, passengers, total and pay-by date (BR-PNR-11). */
function summary(b: Booking, amount: number, currency: string, payBy: string | null): string {
  const cell = `${font}padding:8px 12px;border-bottom:1px solid ${C.line};font-size:14px;color:${C.ink};vertical-align:top`;
  const k = `${font}padding:8px 12px;border-bottom:1px solid ${C.line};font-size:12px;color:${C.muted};vertical-align:top;white-space:nowrap;width:120px`;
  const flights = b.segments.map((s) =>
    `${esc(longDay(s.depart))} · ${esc(s.airline)} ${esc(s.flight)}<br><span style="color:${C.muted}">${esc(time(s.depart))} ${esc(s.fromCity)} (${esc(s.from)}) → ${esc(time(s.arrive))} ${esc(s.toCity)} (${esc(s.to)})</span>`).join("<br>");
  const pax = b.passengers.map((p) => `<span style="font-family:Menlo,Consolas,monospace;font-size:13px">${esc(p.name)}</span>`).join("<br>");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.line};border-radius:10px;border-collapse:separate">
<tr><td style="${k}">Booking reference</td><td style="${cell}"><b style="font-family:Menlo,Consolas,monospace;font-size:16px;color:${C.coral}">${esc(b.pnr)}</b></td></tr>
<tr><td style="${k}">Flights</td><td style="${cell}">${flights}</td></tr>
<tr><td style="${k}">Passengers</td><td style="${cell}">${pax}</td></tr>
<tr><td style="${k}">Total</td><td style="${cell}"><b style="font-size:16px">${esc(amountText(amount, currency))}</b></td></tr>
${payBy ? `<tr><td style="${k};border-bottom:0">Pay by</td><td style="${cell};border-bottom:0"><b>${esc(isoDay(payBy))}</b></td></tr>` : ""}
</table>`;
}

const summaryText = (b: Booking, amount: number, currency: string, payBy: string | null) => [
  `Booking reference: ${b.pnr}`,
  ...b.segments.map((s) => `${longDay(s.depart)} · ${s.airline} ${s.flight} · ${time(s.depart)} ${s.from} → ${time(s.arrive)} ${s.to}`),
  `Passengers: ${b.passengers.map((p) => p.name).join(", ")}`,
  `Total: ${amountText(amount, currency)}`,
  payBy ? `Pay by: ${isoDay(payBy)}` : "",
].filter(Boolean).join("\n");

/** To the customer: one email with the itinerary and the payment link. The PDF is attached by the caller. */
export function linkEmail(b: Booking, o: { amount: number; currency: string; payBy: string; url: string; logo: string }): MailParts {
  const subject = `Your booking ${b.pnr}: review and pay by ${isoDay(o.payBy)} · Sigma Travels`;
  const html = shell(o.logo, `<tr><td style="padding:24px 28px;${font}font-size:15px;line-height:1.6;color:${C.ink}">
  ${P(`Hi ${esc(lead(b))},`)}
  ${P(`Your flights (${esc(route(b))}) are booked and held for you. Please check every detail below, then pay securely online. The full itinerary, with the change and refund rules, is attached as a PDF.`)}
  ${summary(b, o.amount, o.currency, o.payBy)}
  <p style="margin:20px 0 6px">${button(o.url, "Review and pay")}</p>
  ${P(`The link works until ${esc(isoDay(o.payBy))}. On the payment page you can check everything once more, and if something is wrong, press <b>Something is wrong</b> to tell Sunny instead of paying.`, `;font-size:13px;color:${C.muted}`)}
  ${P(`Your card details are entered on a secure payment page; Sigma Travels never sees them. Your ticket number follows after the payment.`, `;font-size:13px;color:${C.muted}`)}
  ${P(`Questions? Call Sunny on ${tel}.`)}
  <p style="margin:0">Best regards,<br><b>Sunny</b><br>${SIGMA.company}</p>
</td></tr>`);
  const text = [
    `Hi ${lead(b)},`,
    `Your flights (${route(b)}) are booked and held for you. Please check every detail, then pay securely online. The full itinerary, with the change and refund rules, is attached as a PDF.`,
    summaryText(b, o.amount, o.currency, o.payBy),
    `Review and pay: ${o.url}`,
    `The link works until ${isoDay(o.payBy)}. If something is wrong, press "Something is wrong" on the payment page instead of paying.`,
    `Questions? Call Sunny on ${SIGMA.phone}.`,
    `Best regards,\nSunny\n${SIGMA.company}`,
  ].join("\n\n");
  return { subject, html, text };
}

/** To Sunny: the customer reported a mistake and the link is paused (BR-PNR-24). */
export function issueEmail(b: Booking, issue: IssueReport, o: { customerEmail: string; agentUrl: string; logo: string }): MailParts {
  const what = ISSUE_KINDS[issue.kind];
  const subject = `⚠️ ${b.pnr}: customer says "${what}" is wrong · payment paused`;
  const html = shell(o.logo, `<tr><td style="padding:24px 28px;${font}font-size:15px;line-height:1.6;color:${C.ink}">
  ${P(`The customer on <b style="font-family:Menlo,Consolas,monospace">${esc(b.pnr)}</b> (${esc(o.customerEmail)}) pressed <b>Something is wrong</b> instead of paying. <b>The payment link is paused</b> and can't be paid.`)}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.line};border-left:4px solid ${C.coral};border-radius:8px;border-collapse:separate"><tr><td style="${font}padding:12px 16px">
    <div style="font-size:11px;font-weight:bold;color:${C.coral};letter-spacing:.06em">WHAT IS WRONG: ${esc(what.toUpperCase())}</div>
    <div style="font-size:15px;color:${C.ink};margin-top:6px">${esc(issue.message).replace(/\n/g, "<br>")}</div>
  </td></tr></table>
  ${P("Fix the booking in Sabre, then open it on the Agent desk and make a new payment link.", ";margin-top:16px")}
  <p style="margin:0 0 6px">${button(o.agentUrl, "Open on the Agent desk")}</p>
  <p style="margin:14px 0 6px;font-size:12px;font-weight:bold;color:${C.muted};letter-spacing:.06em">THE BOOKING AS SENT</p>
  ${summary(b, b.fare.total, b.fare.currency, null)}
</td></tr>`);
  const text = [`${b.pnr}: the customer (${o.customerEmail}) pressed "Something is wrong". The payment link is paused.`, `What is wrong: ${what}`, issue.message, `Fix it in Sabre, then make a new payment link: ${o.agentUrl}`].join("\n\n");
  return { subject, html, text };
}

/** To Sunny: the customer paid; issue the ticket (BR-PNR-25). The only confirmation Sunny gets. */
export function paidForSunny(b: Booking, o: { amount: number; currency: string; reference: string; rail: "stripe" | "sabre"; customerEmail: string; agentUrl: string; logo: string }): MailParts {
  const subject = `✅ Payment received: ${b.pnr} · ${amountText(o.amount, o.currency)} · issue the ticket by ${longDay(b.ticketingDeadline)}`;
  const k = `${font}padding:7px 0;font-size:13px;color:${C.muted};width:150px`, v = `${font}padding:7px 0;font-size:15px;color:${C.ink}`;
  const html = shell(o.logo, `<tr><td style="padding:24px 28px;${font}font-size:15px;line-height:1.6;color:${C.ink}">
  ${P(`<b style="color:${C.green}">The customer has paid.</b> Please confirm the payment in Sabre and issue the ticket.`)}
  <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    <tr><td style="${k}">Booking reference</td><td style="${v}"><b style="font-family:Menlo,Consolas,monospace">${esc(b.pnr)}</b></td></tr>
    <tr><td style="${k}">Amount</td><td style="${v}"><b>${esc(amountText(o.amount, o.currency))}</b> via ${o.rail === "stripe" ? "Stripe" : "Sabre"}</td></tr>
    <tr><td style="${k}">Payment reference</td><td style="${v};font-family:Menlo,Consolas,monospace;font-size:13px">${esc(o.reference)}</td></tr>
    <tr><td style="${k}">Ticketing deadline</td><td style="${v}"><b style="color:${C.coral}">${esc(longDay(b.ticketingDeadline))}, ${esc(time(b.ticketingDeadline))}</b></td></tr>
    <tr><td style="${k}">Customer</td><td style="${v}">${esc(o.customerEmail)}</td></tr>
  </table>
  <p style="margin:16px 0 12px;padding:10px 14px;background:${C.soft};border-left:3px solid ${C.coral};border-radius:6px"><b>Reminder:</b> issue the ticket in Sabre before the deadline, then send the ticket number to the customer.</p>
  <p style="margin:0">${button(o.agentUrl, "Open on the Agent desk")}</p>
</td></tr>`);
  const text = [`Payment received for ${b.pnr}.`, `Amount: ${amountText(o.amount, o.currency)} via ${o.rail === "stripe" ? "Stripe" : "Sabre"}`, `Reference: ${o.reference}`, `Ticketing deadline: ${longDay(b.ticketingDeadline)}, ${time(b.ticketingDeadline)}`, `Customer: ${o.customerEmail}`, "Reminder: issue the ticket in Sabre before the deadline.", o.agentUrl].join("\n");
  return { subject, html, text };
}

/** To the customer: payment receipt (BR-PNR-26). */
export function receiptEmail(b: Booking, o: { amount: number; currency: string; reference: string; paidAt: string; logo: string }): MailParts {
  const subject = `Payment received for booking ${b.pnr} · Sigma Travels`;
  const html = shell(o.logo, `<tr><td style="padding:24px 28px;${font}font-size:15px;line-height:1.6;color:${C.ink}">
  ${P(`Hi ${esc(lead(b))},`)}
  ${P(`Thank you. We have received your payment of <b>${esc(amountText(o.amount, o.currency))}</b> for booking <b style="font-family:Menlo,Consolas,monospace">${esc(b.pnr)}</b>.`)}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.soft};border-radius:10px"><tr><td style="${font}padding:14px 16px;font-size:14px;color:${C.ink};line-height:1.7">
    <span style="color:${C.muted}">Amount paid</span> <b>${esc(amountText(o.amount, o.currency))}</b><br>
    <span style="color:${C.muted}">Payment reference</span> <span style="font-family:Menlo,Consolas,monospace;font-size:13px">${esc(o.reference)}</span><br>
    <span style="color:${C.muted}">Date</span> ${esc(isoDay(o.paidAt))}
  </td></tr></table>
  <p style="margin:16px 0 8px;font-size:12px;font-weight:bold;color:${C.muted};letter-spacing:.06em">YOUR BOOKING</p>
  ${summary(b, o.amount, o.currency, null)}
  ${P("<b>What happens next:</b> Sunny issues your ticket and emails you the ticket number. You need the ticket number to travel.", ";margin-top:16px")}
  ${P(`Questions? Call Sunny on ${tel}.`)}
  <p style="margin:0">Best regards,<br><b>Sunny</b><br>${SIGMA.company}</p>
</td></tr>`);
  const text = [`Hi ${lead(b)},`, `We have received your payment of ${amountText(o.amount, o.currency)} for booking ${b.pnr}.`, `Payment reference: ${o.reference}\nDate: ${isoDay(o.paidAt)}`, summaryText(b, o.amount, o.currency, null), "Sunny will issue your ticket and email you the ticket number.", `Questions? Call ${SIGMA.phone}.`, `Sunny, ${SIGMA.company}`].join("\n\n");
  return { subject, html, text };
}
