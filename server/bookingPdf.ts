import type { PDFFont, PDFImage, PDFPage, RGB } from "pdf-lib";
import type { Booking } from "../shared/booking.js";
import { amountText, displayName, isoDay, longDay, PAX_TYPE, STATUS_WORD, time } from "../shared/bookingFormat.js";
import { safe } from "../shared/pdfText.js";
import { SIGMA } from "./customerEmail.js";

/**
 * The full itinerary for a Sabre booking, attached to the payment email (BR-PNR-12):
 * booking reference, passengers (never passport numbers), flights, fare, pay-by date,
 * change and refund rules, and contact details. Sunset Coral, like the site.
 */
export async function buildBookingPdf(b: Booking, o: { amount: number; currency: string; payBy: string; logo?: Uint8Array | null }): Promise<{ bytes: Uint8Array; filename: string }> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  doc.setTitle(`Sigma Travels · Itinerary ${b.pnr}`);
  doc.setAuthor(SIGMA.company);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let logo: PDFImage | null = null;
  try { logo = o.logo ? await doc.embedPng(o.logo) : null; } catch { logo = null; }

  const hex = (h: string) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
  const C = { ink: hex("#2b1a14"), muted: hex("#7a6359"), line: hex("#ecdcd0"), soft: hex("#faf5ef"), coral: hex("#c8472b") };

  const PW = 595.28, PH = 841.89, M = 44, W = PW - 2 * M, FOOT = 90;
  let page: PDFPage = doc.addPage([PW, PH]);
  let y = PH - M;
  const text = (s: string, x: number, yy: number, size: number, f: PDFFont = font, color: RGB = C.ink) => {
    const t = safe(s);
    if (t) page.drawText(t, { x, y: yy, size, font: f, color });
  };
  const right = (s: string, xr: number, yy: number, size: number, f: PDFFont = font, color: RGB = C.ink) =>
    text(s, xr - f.widthOfTextAtSize(safe(s), size), yy, size, f, color);
  const label = (s: string, x: number, yy: number) => text(s.toUpperCase(), x, yy, 7.5, bold, C.muted);
  /** Wraps a paragraph to the width; returns the lines. */
  const wrap = (s: string, size: number, f: PDFFont, max: number) => {
    const lines: string[] = [];
    let line = "";
    for (const w of safe(s).split(" ")) {
      const next = line ? `${line} ${w}` : w;
      if (f.widthOfTextAtSize(next, size) > max && line) { lines.push(line); line = w; } else line = next;
    }
    if (line) lines.push(line);
    return lines;
  };
  const need = (h: number) => { if (y - h < FOOT) { page = doc.addPage([PW, PH]); y = PH - M; } };
  const heading = (s: string) => { need(40); y -= 8; label(s, M, y); y -= 8; page.drawLine({ start: { x: M, y }, end: { x: PW - M, y }, thickness: 0.6, color: C.line }); y -= 16; };

  /* ---- header ---- */
  if (logo) {
    const h = 36, w = (logo.width / logo.height) * h;
    page.drawImage(logo, { x: M, y: y - h, width: w, height: h });
  } else text(SIGMA.company, M, y - 24, 16, bold, C.coral);
  right("Booking itinerary", PW - M, y - 16, 17, bold);
  right(`Booking reference (PNR) ${b.pnr}`, PW - M, y - 30, 9.5, font, C.muted);
  y -= 48;
  page.drawRectangle({ x: M, y, width: W, height: 2, color: C.coral });
  y -= 26;

  /* ---- summary box ---- */
  const boxH = 54;
  page.drawRectangle({ x: M, y: y - boxH + 14, width: W, height: boxH, color: C.soft, borderColor: C.line, borderWidth: 0.75 });
  const col = W / 3;
  label("Booking reference", M + 14, y); label("Total to pay", M + 14 + col, y); label("Pay by", M + 14 + 2 * col, y);
  y -= 20;
  text(b.pnr, M + 14, y, 16, bold, C.coral);
  text(amountText(o.amount, o.currency), M + 14 + col, y, 14, bold);
  text(isoDay(o.payBy), M + 14 + 2 * col, y, 12, bold);
  y -= 14;
  text(`${b.passengers.length} passenger${b.passengers.length > 1 ? "s" : ""}`, M + 14 + col, y, 8.5, font, C.muted);
  text("The payment link stops working after this date", M + 14 + 2 * col, y, 7.5, font, C.muted);
  y -= 26;

  /* ---- passengers ---- */
  heading("Passengers (names as in the passports)");
  b.passengers.forEach((p, i) => {
    need(16);
    text(`${i + 1}.`, M, y, 10, font, C.muted);
    text(p.name, M + 18, y, 10.5, bold);
    text(displayName(p.name), M + 210, y, 10, font, C.muted);
    right(PAX_TYPE[p.type], PW - M, y, 10, font, C.muted);
    y -= 16;
  });

  /* ---- flights ---- */
  heading("Flights (local times)");
  for (const s of b.segments) {
    need(44);
    const plus = s.arrive.slice(0, 10) !== s.depart.slice(0, 10);
    text(longDay(s.depart), M, y, 10, bold);
    text(`${s.airline} ${s.flight}`, M + 120, y, 10, bold);
    right(STATUS_WORD[s.status] ?? s.status, PW - M, y, 9, font, s.status === "HK" ? C.ink : C.coral);
    y -= 14;
    text(`${time(s.depart)}  ${s.fromCity} (${s.from})  ->  ${time(s.arrive)}${plus ? " (+1)" : ""}  ${s.toCity} (${s.to})`, M + 120, y, 10);
    y -= 13;
    text(`${s.cabin} · Baggage ${s.baggage}`, M + 120, y, 9, font, C.muted);
    y -= 18;
  }

  /* ---- fare ---- */
  heading("Fare");
  const fareRow = (k: string, v: string, strong = false) => { need(16); text(k, M, y, 10, strong ? bold : font); right(v, PW - M, y, strong ? 11.5 : 10, strong ? bold : font); y -= 16; };
  fareRow(`Base fare (${b.passengers.length} passenger${b.passengers.length > 1 ? "s" : ""})`, amountText(b.fare.base, b.fare.currency));
  fareRow("Taxes and fees", amountText(b.fare.taxes, b.fare.currency));
  fareRow("Total to pay", amountText(o.amount, o.currency), true);

  /* ---- rules ---- */
  heading("Change and refund rules");
  for (const line of wrap(b.fareRules || "Ask your travel agent for the rules of this fare.", 10, font, W)) { need(14); text(line, M, y, 10); y -= 14; }
  y -= 4;
  for (const line of wrap("The ticket is issued after the payment is received. Check every name, date and amount before paying; if anything is wrong, use \"Something is wrong\" on the payment page or call us.", 9, font, W)) { need(13); text(line, M, y, 9, font, C.muted); y -= 13; }

  /* ---- contact ---- */
  heading("Contact details");
  need(48);
  label("Your travel agent", M, y); label("On this booking", M + W / 2, y);
  y -= 15;
  text(`Sunny · ${SIGMA.company}`, M, y, 10, bold); text(b.contact.email, M + W / 2, y, 10);
  y -= 13;
  text(`${SIGMA.phone} · ${SIGMA.email}`, M, y, 10); text(b.contact.phone, M + W / 2, y, 10);
  y -= 13;
  text(SIGMA.address, M, y, 9, font, C.muted);

  /* ---- footer on every page ---- */
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    page = p;
    const fy = M + 16;
    p.drawLine({ start: { x: M, y: fy + 16 }, end: { x: PW - M, y: fy + 16 }, thickness: 0.5, color: C.line });
    text("This is an itinerary, not a ticket. The ticket number is sent after payment.", M, fy + 4, 8, font, C.muted);
    text(SIGMA.company, M, fy - 10, 8.5, bold);
    text(`${SIGMA.address}  ·  ${SIGMA.phone}  ·  ${SIGMA.email}  ·  ${SIGMA.web}`, M, fy - 22, 8, font, C.muted);
    if (pages.length > 1) right(`Page ${i + 1} of ${pages.length}`, PW - M, fy + 4, 8, font, C.muted);
  });

  return { bytes: await doc.save(), filename: `Sigma-itinerary-${b.pnr}.pdf` };
}
