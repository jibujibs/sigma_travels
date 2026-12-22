import { waitUntil } from "@vercel/functions";
import { requireUser } from "../server/auth.js";
import { canEmailAnyone, sendEmail, type Attachment } from "../server/email.js";
import { buildItineraryPdf } from "../shared/itineraryPdf.js";
import { voiceEmail } from "../server/voiceEmail.js";
import { customerPdfEmail, SIGMA } from "../server/customerEmail.js";
import { handle, HttpError, json, parseBody } from "../server/http.js";
import { originOf } from "../server/payments.js";
import { downloadAudio, insertVoice, isMissingColumn, listVoiceLight, signedAudioUrl, updateVoice, uploadAudio, voiceByChooseToken, voiceById, type VoiceListRow, type VoiceRow } from "../server/supabase.js";
import { checkPassengers, chooseSubmitSchema, isInternational, type ChoiceRecord, type ChooseView, type CustomerChoice } from "../shared/choose.js";
import { choiceForCustomer, choiceForSunny } from "../server/chooseEmail.js";
import { flightsConfigured, returnFlights, searchFlights, withTopPicks } from "../server/flights.js";
import { readTrip, transcribe } from "../server/voice.js";
import { autoSearchBlockers, currencyOf, pickPrice, queryFromTrip, topPicksOf, type FlightQuery, type ShortlistItem, type VoiceFlights } from "../shared/flights.js";
import { customerQuestions, normalizeTrip, properName, withDateCheck, voicePatchSchema, voiceSubmitSchema, type VoiceCheck, type VoiceRequest, type VoiceTrip } from "../shared/voice.js";

/**
 * Voice messages for Sunny.
 *   POST  /api/voice  { name, phone, email, audio, mime, seconds }  customer leaves a message (Customer tab)
 *   GET   /api/voice                                               Sunny's inbox (Agent tab)
 *   PATCH /api/voice  { id, status }                               Sunny updates the status
 *   PATCH /api/voice  { id, action: "save-trip", trip }            Sunny corrects the trip details
 *   PATCH /api/voice  { id, action: "read-trip" }                  Gemini reads the trip from the text again
 *   PATCH /api/voice  { id, action: "retry" }                      voice → text again from the saved recording
 *   PATCH /api/voice  { id, action: "answer", answers }             the customer types what was missing (from, to, date)
 *   PATCH /api/voice  { id, action: "confirm" }                    the customer confirms the trip: search + email start
 *   PATCH /api/voice  { id, action: "flights-search", query }       real flights (Google Flights via SerpApi)
 *   PATCH /api/voice  { id, action: "flights-return", query, token } return flights for one outbound flight
 *   PATCH /api/voice  { id, action: "flights-save", shortlist }      Sunny's chosen options
 *   PATCH /api/voice  { id, action: "email-pdf", to, cc, note, pdf } email the itinerary PDF to the customer (Gmail),
 *                                                                   with a "Choose this option" button per option
 *   GET   /api/voice?choose=<token>                                 public: the customer's choose page (no sign-in)
 *   POST  /api/voice?choose=<token>  { option, passengers, contact } public: the customer confirms an option + passport details
 * Request Tickets reads the message first (voice → text → trip, about 10-20 s). If the from city, the
 * destination city or the date is missing, the customer is asked for it (POST returns the questions,
 * then PATCH "answer"); once complete the customer confirms it (PATCH "confirm"), then the flight search and Sunny's email run in the background
 * (waitUntil) and the Agent tab shows the results when ready.
 * Sign-in is required for now, like the rest of the site (demo); the Customer tab can be opened up later.
 * (api/diag.ts was folded into a rewrite to make room for this file: the Vercel Hobby plan allows 12 functions.)
 */

const extOf = (mime: string) => (/webm/.test(mime) ? "webm" : /ogg/.test(mime) ? "ogg" : /mp4|m4a|aac/.test(mime) ? "m4a" : /mpeg|mp3/.test(mime) ? "mp3" : /wav/.test(mime) ? "wav" : "audio");

const FLIGHTS_SQL = "Run this in the Supabase SQL Editor: alter table public.voice_requests add column if not exists flights jsonb;";
const today = () => new Date().toISOString().slice(0, 10);

/** Stored flights, or null (rows from before phase C, or before the flights column exists). */
const flightsOf = (r: VoiceRow): VoiceFlights | null => {
  const f = r.flights as VoiceFlights | null | undefined;
  return f && typeof f === "object" ? {
    search: f.search ?? null, shortlist: Array.isArray(f.shortlist) ? f.shortlist : [],
    ...(f.note ? { note: f.note } : {}), ...(Array.isArray(f.emailed) ? { emailed: f.emailed } : {}),
  } : null;
};

/** Saves the flights; null when the flights column hasn't been added yet. */
async function saveFlights(id: string, flights: VoiceFlights): Promise<VoiceRow | null> {
  try {
    return await updateVoice(id, { flights });
  } catch (e) {
    if (!isMissingColumn(e, "flights")) throw e;
    console.warn("[voice] flights column missing; " + FLIGHTS_SQL);
    return null;
  }
}

const TRIP_SQL = "Run supabase/voice_requests.sql again in the Supabase SQL Editor (it adds the trip column).";

/** Rows saved before phase B, or before the trip column exists, have no trip: null. */
const tripOf = (r: VoiceRow): VoiceTrip | null => normalizeTrip(r.trip, Boolean((r.trip as { edited?: boolean } | null)?.edited));

const CHOICE_SQL = "Run supabase/voice_requests.sql again in the Supabase SQL Editor (it adds the choice and choose_token columns).";

/** The options emailed to the customer and what they chose (null before the first email with buttons). */
const choiceRecordOf = (r: VoiceRow): ChoiceRecord | null => {
  const c = r.choice as ChoiceRecord | null | undefined;
  return c && typeof c === "object" && Array.isArray(c.offered) ? { offered: c.offered, offeredAt: c.offeredAt ?? "", chosen: c.chosen ?? null } : null;
};

/** A secret for the customer's choose link, kept on the row (null when the column isn't there yet). */
async function chooseTokenFor(r: VoiceRow): Promise<string | null> {
  if (r.choose_token) return r.choose_token;
  if (!("choose_token" in r)) return null;
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  await updateVoice(r.id, { choose_token: token });
  return token;
}

/** Ticketed or closed: the customer can't change their choice any more. */
const choiceLocked = (r: VoiceRow) => r.status === "ticketed" || r.status === "closed";

/** Background work gets this long before the inbox stops showing "processing" and offers Try again. */
const PROCESSING_MS = 3 * 60_000;
const isProcessing = (r: Pick<VoiceRow, "transcript_en" | "error" | "created_at">) => !r.transcript_en && !r.error && Date.now() - Date.parse(r.created_at) < PROCESSING_MS;
/** Text is ready and the automatic flight search is still running in the background (the inbox keeps checking). */
function isSearching(r: Pick<VoiceRow, "transcript_en" | "error" | "created_at" | "trip">, flightsColumn: boolean, searchedOrNoted: boolean): boolean {
  if (!r.transcript_en || r.error || !flightsConfigured() || !flightsColumn) return false;
  const trip = tripOf(r as VoiceRow);
  if (!trip || autoSearchBlockers(trip, today()).length || searchedOrNoted) return false;
  return Date.now() - Date.parse(r.created_at) < PROCESSING_MS;
}

/** A light list entry: no flights and no recording link (both load when Sunny opens the request: GET ?id=). */
function toListView(r: VoiceListRow): VoiceRequest {
  const flightsColumn = "flights_at" in r;
  return {
    id: r.id, createdAt: r.created_at, name: properName(r.name), phone: r.phone ?? "", email: r.email ?? "",
    seconds: r.seconds, audioUrl: null, language: r.language ?? "", transcript: r.transcript ?? "", english: r.transcript_en ?? "",
    status: r.status,
    ...(r.error ? { error: r.error } : !r.transcript_en && !isProcessing(r) ? { error: "The voice wasn't turned into text. Press Try again." } : {}),
    processing: isProcessing(r),
    searching: isSearching(r, flightsColumn, Boolean(r.flights_at || r.flights_note)),
    trip: withDateCheck(tripOf(r as VoiceRow), r.created_at),
    tripSaved: "trip" in r,
    flights: null,
    flightsSaved: flightsColumn,
    light: true,
    flightsAt: r.flights_at ?? r.flights_note ?? "",
    ...(r.chosen_at ? { chosenAt: r.chosen_at } : {}),
  };
}

async function toView(r: VoiceRow): Promise<VoiceRequest> {
  return {
    id: r.id,
    createdAt: r.created_at,
    name: properName(r.name),
    phone: r.phone ?? "",
    email: r.email ?? "",
    seconds: r.seconds,
    audioUrl: await signedAudioUrl(r.audio_path),
    language: r.language ?? "",
    transcript: r.transcript ?? "",
    english: r.transcript_en ?? "",
    status: r.status,
    ...(r.error ? { error: r.error } : !r.transcript_en && !isProcessing(r) ? { error: "The voice wasn't turned into text. Press Try again." } : {}),
    processing: isProcessing(r),
    searching: isSearching(r, "flights" in r, Boolean(flightsOf(r)?.search || flightsOf(r)?.note)),
    trip: withDateCheck(tripOf(r), r.created_at),
    tripSaved: "trip" in r,
    flights: flightsOf(r),
    flightsSaved: "flights" in r,
    choice: choiceRecordOf(r)?.chosen ?? null,
  };
}

/** Saves the trip; if the trip column hasn't been added yet, keeps everything else working. */
async function saveTrip(id: string, trip: VoiceTrip | null, extra: Partial<VoiceRow> = {}): Promise<VoiceRow | null> {
  try {
    return await updateVoice(id, { ...extra, trip });
  } catch (e) {
    if (!isMissingColumn(e, "trip")) throw e;
    console.warn("[voice] trip column missing; " + TRIP_SQL);
    return Object.keys(extra).length ? await updateVoice(id, extra) : null;
  }
}

/**
 * Voice → text → trip details (one Gemini call). Never throws: a failure is saved on the row
 * (failed: true) so the Agent tab can show it and offer Try again.
 */
async function readVoice(row: VoiceRow, audio: string, mime: string): Promise<{ row: VoiceRow; trip: VoiceTrip | null; failed: boolean }> {
  try {
    const t = await transcribe(audio, mime, new Date(row.created_at));
    const trip = withDateCheck(t.trip, row.created_at);
    const fields = { language: t.language, transcript: t.transcript, transcript_en: t.english, error: t.transcript ? null : "No speech could be heard in the recording." };
    return { row: (await saveTrip(row.id, trip, fields)) ?? { ...row, ...fields }, trip, failed: false };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.warn(`[voice] transcription failed for ${row.id}: ${reason}`);
    const error = `Couldn't turn the voice into text: ${reason}`;
    return { row: (await updateVoice(row.id, { error }).catch(() => null)) ?? { ...row, error }, trip: null, failed: true };
  }
}

/** After the message is read: the automatic flight search, then (notify) the email to Sunny and the team. */
async function finishVoice(row: VoiceRow, trip: VoiceTrip | null, origin: string, notify: boolean): Promise<VoiceRow> {
  row = await autoFlights(row, trip);
  if (!notify) return row;

  // Tell Sunny (and the team on CC) by email, with the Top 3 itinerary PDF attached when flights were found.
  // Best effort: the message is already in Sunny's inbox.
  const pdf = await top3Pdf(row, trip, origin);
  const mail = await sendEmail({
    // The button opens this request in the Agent tab (not just the newest one).
    ...voiceEmail(row, trip, flightsOf(row), `${origin}/?voice=${row.id}`, `${origin}/sigma-logo.png`, Boolean(pdf)),
    ...(pdf ? { attachments: [pdf] } : {}),
  });
  if (!mail.ok) console.warn(`[voice] email not sent: ${mail.reason}`);
  return row;
}

/** Voice → text → trip → flights (Try again in the Agent tab). */
async function processVoice(row: VoiceRow, audio: string, mime: string, origin: string, notify: boolean): Promise<VoiceRow> {
  const read = await readVoice(row, audio, mime);
  return finishVoice(read.row, read.trip, origin, notify);
}

/**
 * The Customer tab's check: what the customer still has to tell us before the message counts as sent.
 * When Gemini itself failed, nothing is asked (the message goes to Sunny, who can press Try again).
 */
const questionsFor = (read: { row: VoiceRow; trip: VoiceTrip | null; failed: boolean }) =>
  read.failed ? [] : customerQuestions(read.trip, today(), Boolean(read.row.transcript?.trim()));

/**
 * The same itinerary PDF Sunny can download, made on the server for the automatic Top 3 picks (one per airline).
 * Never throws: without flights, or if anything fails, the email simply goes without it.
 */
async function top3Pdf(row: VoiceRow, trip: VoiceTrip | null, origin: string): Promise<Attachment | null> {
  try {
    const s = flightsOf(row)?.search;
    if (!s?.options.length) return null;
    // Return trip: each pick already holds its return flight (searched with the Top 3), so the PDF shows both.
    const items: ShortlistItem[] = topPicksOf(s, trip?.airline ?? "").map((t) => ({
      id: `${t.option.id}|${t.back?.id ?? ""}`, out: t.option, back: t.back ?? null, price: pickPrice(t), query: s.query, googleUrl: s.googleUrl, addedAt: s.at, currency: currencyOf(s),
    }));
    const png = await fetch(`${origin}/sigma-logo.png`, { signal: AbortSignal.timeout(5_000) })
      .then(async (r) => (r.ok && (r.headers.get("content-type") ?? "").includes("png") ? new Uint8Array(await r.arrayBuffer()) : null))
      .catch(() => null);
    const { bytes } = await buildItineraryPdf(
      { name: properName(row.name), phone: row.phone ?? "", email: row.email ?? "" }, items,
      { logo: png, note: s.query.return ? (items.every((i) => i.back) ? "Prices are for the whole round trip." : "Prices are for the whole round trip; Sunny confirms the return flight when booking.") : undefined },
    );
    const first = (properName(row.name).split(" ")[0] || "customer").replace(/[^A-Za-z0-9]+/g, "");
    return { filename: `Sigma-Top3-${first}-${s.query.depart}.pdf`, content: Buffer.from(bytes), contentType: "application/pdf" };
  } catch (e) {
    console.warn(`[voice] Top 3 PDF not made for ${row.id}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * After the voice is read: search real flights by itself, but only when the customer clearly said from, to
 * (a city with an airport) and an exact date. Never throws; a failure is noted for Sunny, who can search himself.
 */
const TRIP_KEYS = ["from", "to", "depart", "return", "adults", "children", "infants", "cabin"] as const;
const sameTrip = (a: FlightQuery, b: FlightQuery) => TRIP_KEYS.every((k) => a[k] === b[k]);

async function autoFlights(row: VoiceRow, trip: VoiceTrip | null): Promise<VoiceRow> {
  if (!flightsConfigured() || !trip || autoSearchBlockers(trip, today()).length) return row;
  const existing = flightsOf(row);
  const query = queryFromTrip(trip, today());
  // Already searched for these same details (e.g. Try again, or Read again found nothing new): don't spend another search.
  if (existing?.search && sameTrip(existing.search.query, query)) return row;
  let flights: VoiceFlights;
  try {
    flights = { search: await withTopPicks(await searchFlights(query, true), trip.airline ?? ""), shortlist: existing?.shortlist ?? [], ...(existing?.emailed ? { emailed: existing.emailed } : {}) };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.warn(`[voice] automatic flight search failed for ${row.id}: ${reason}`);
    flights = { search: null, shortlist: existing?.shortlist ?? [], ...(existing?.emailed ? { emailed: existing.emailed } : {}), note: `The automatic flight search didn't work: ${reason}` };
  }
  return (await saveFlights(row.id, flights).catch(() => null)) ?? row;
}

export const POST = handle(async (request) => {
  const choose = new URL(request.url).searchParams.get("choose");
  if (choose !== null) return json(await submitChoice(request, choose));
  const user = await requireUser(request);
  const body = await parseBody(request, voiceSubmitSchema);
  const mime = body.mime.split(";")[0].trim().toLowerCase();

  // Keep the recording first, so nothing is lost even if a later step fails.
  const path = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${extOf(mime)}`;
  await uploadAudio(path, Buffer.from(body.audio, "base64"), mime);
  const row = await insertVoice({
    name: body.name, phone: body.phone || null, email: body.email || null,
    audio_path: path, audio_mime: mime, seconds: body.seconds, submitted_by: user.email,
  });

  // The customer replaced an earlier message that was missing details: close that one so Sunny sees only this.
  if (body.replaces) await closeIfMine(body.replaces, user.email);

  // Read the message now (about 10-20 s), so the customer can be asked for anything missing
  // (from, to, date) before the message counts as sent.
  const read = await readVoice(row, body.audio, mime);
  const missing = questionsFor(read);
  const check: VoiceCheck = { id: row.id, missing, heard: read.row.transcript_en ?? "" };
  if (missing.length) return json(check);
  // Gemini couldn't read it: nothing to confirm, so it goes straight to Sunny (Try again in the Agent tab).
  if (read.failed || !read.trip) {
    waitUntil(finishVoice(read.row, read.trip, originOf(request), true).catch((e) => console.error("[voice] background step failed", e)));
    return json(check);
  }
  // Complete: the customer checks what was understood; "Yes, send" (PATCH confirm) starts search and email.
  await awaitConfirm(read.row);
  return json({ ...check, confirm: read.trip });
});

/** Shown to Sunny while the customer checks the details; the automatic search replaces it once they confirm. */
const AWAITING_CONFIRM = "Waiting for the customer to confirm the trip details.";

/** Complete: keep search and email until the customer confirms (the Agent tab shows that it's waiting). */
async function awaitConfirm(row: VoiceRow): Promise<void> {
  await saveFlights(row.id, { search: null, shortlist: [], note: AWAITING_CONFIRM }).catch(() => null);
}

/** Closes the customer's own earlier, incomplete message (never someone else's). */
async function closeIfMine(id: string, email: string): Promise<void> {
  const prev = await voiceById(id).catch(() => null);
  if (prev && prev.submitted_by === email && prev.status === "new") await updateVoice(id, { status: "closed" }).catch(() => null);
}

export const GET = handle(async (request) => {
  const choose = new URL(request.url).searchParams.get("choose");
  if (choose !== null) return json(await chooseView(choose));
  await requireUser(request);
  // GET ?id=…: one request in full (flights + a fresh recording link), for the request Sunny opens.
  const id = new URL(request.url).searchParams.get("id");
  if (id) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(400, "Bad request id.");
    const row = await voiceById(id);
    if (!row) throw new HttpError(404, "That voice request wasn't found.");
    return json({ request: await toView(row) });
  }
  // The list: light rows, no flights and no recording links (one database call, a few KB).
  const rows = await listVoiceLight();
  return json({ requests: rows.map(toListView) });
});

export const PATCH = handle(async (request) => {
  const user = await requireUser(request);
  const body = await parseBody(request, voicePatchSchema);
  let row: VoiceRow | null;

  if ("action" in body && body.action === "answer") {
    // The customer typed what was missing (Customer tab): read the trip again with their answers.
    const current = await voiceById(body.id);
    if (!current || current.submitted_by !== user.email) throw new HttpError(404, "That voice message wasn't found.");
    const a = body.answers;
    const typed = [a.from && `flying from ${a.from}`, a.to && `flying to ${a.to}`, a.date && `travel date ${a.date}`].filter(Boolean).join("; ");
    if (!typed) throw new HttpError(400, "Type the missing details first.");
    // "Change details" sends From, To and Date together: they replace the earlier typed line, so Sunny sees one.
    const base = body.replace ? (current.transcript_en ?? "").replace(/\s*\(Typed by the customer: [^)]*\)\s*/g, "\n").trim() : current.transcript_en ?? "";
    const english = `${base}\n\n(Typed by the customer: ${typed}.)`.trim();
    const trip = withDateCheck(await readTrip(english, new Date(current.created_at)), current.created_at);
    const saved = (await saveTrip(current.id, trip, { transcript_en: english })) ?? { ...current, transcript_en: english };
    const read = { row: saved, trip, failed: false };
    const missing = questionsFor(read);
    const check: VoiceCheck = { id: current.id, missing, heard: english };
    if (missing.length || !trip) return json(check);
    await awaitConfirm(saved);
    return json({ ...check, confirm: trip });
  } else if ("action" in body && body.action === "confirm") {
    // The customer pressed "Yes, send": now search flights and email Sunny (once).
    const current = await voiceById(body.id);
    if (!current || current.submitted_by !== user.email) throw new HttpError(404, "That voice message wasn't found.");
    const trip = tripOf(current);
    if (questionsFor({ row: current, trip, failed: false }).length) throw new HttpError(409, "Some trip details are still missing.");
    if (flightsOf(current)?.note === AWAITING_CONFIRM) {
      await saveFlights(current.id, { search: null, shortlist: [] }).catch(() => null);
      waitUntil(finishVoice(current, trip, originOf(request), true).catch((e) => console.error("[voice] background step failed", e)));
    }
    const check: VoiceCheck = { id: current.id, missing: [], heard: current.transcript_en ?? "" };
    return json(check);
  } else if ("status" in body) {
    row = await updateVoice(body.id, { status: body.status });
  } else if (body.action === "save-trip") {
    const trip = normalizeTrip(body.trip, true);
    if (!(await voiceById(body.id))) throw new HttpError(404, "That voice message wasn't found.");
    row = await saveTrip(body.id, trip);
    if (!row) throw new HttpError(503, `Trip details can't be saved yet. ${TRIP_SQL}`);
    // Sunny filled in what was missing: search by itself once the details are complete.
    row = await autoFlights(row, trip);
  } else if (body.action === "retry") {
    const current = await voiceById(body.id);
    if (!current) throw new HttpError(404, "That voice message wasn't found.");
    const audio = (await downloadAudio(current.audio_path)).toString("base64");
    await updateVoice(current.id, { error: null });
    row = await processVoice({ ...current, error: null }, audio, current.audio_mime, originOf(request), false);
  } else if (body.action === "flights-search") {
    const current = await voiceById(body.id);
    if (!current) throw new HttpError(404, "That voice message wasn't found.");
    if (body.query.depart < today()) throw new HttpError(400, "The departure date has passed. Choose a future date.");
    const search = await withTopPicks(await searchFlights(body.query), tripOf(current)?.airline ?? "");
    const prev = flightsOf(current);
    const flights: VoiceFlights = { search, shortlist: prev?.shortlist ?? [], ...(prev?.emailed ? { emailed: prev.emailed } : {}) };
    row = await saveFlights(body.id, flights);
    // Column missing: still show the results, they just aren't kept.
    if (!row) return json({ request: { ...(await toView(current)), flights, flightsSaved: false } });
  } else if (body.action === "flights-return") {
    if (!(await voiceById(body.id))) throw new HttpError(404, "That voice message wasn't found.");
    return json({ returns: await returnFlights(body.query, body.token) });
  } else if (body.action === "email-pdf") {
    // Sunny emails the itinerary PDF (made in the browser) to the customer, through Gmail.
    const current = await voiceById(body.id);
    if (!current) throw new HttpError(404, "That voice message wasn't found.");
    const prev = flightsOf(current);
    if (!prev?.shortlist.length) throw new HttpError(400, "Add at least one flight to Sunny's options first.");
    if (!canEmailAnyone()) throw new HttpError(503, "Emailing customers needs Gmail: add GMAIL_USER and GMAIL_APP_PASSWORD in Vercel (and .env.local), then redeploy.");
    const pdf = Buffer.from(body.pdf, "base64");
    if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new HttpError(400, "That isn't a PDF.");
    const origin = originOf(request);
    // Each option gets a "Choose this option" button to the customer's own page (once the columns exist).
    const token = await chooseTokenFor(current).catch((e) => { if (isMissingColumn(e, "choose_token")) return null; throw e; });
    if (token) {
      const record = choiceRecordOf(current);
      await updateVoice(current.id, { choice: { offered: prev.shortlist, offeredAt: new Date().toISOString(), chosen: record?.chosen ?? null } satisfies ChoiceRecord });
    } else console.warn("[voice] choose buttons left out of the email; " + CHOICE_SQL);
    const mail = customerPdfEmail(current.name, prev.shortlist, body.note, `${origin}/sigma-logo.png`, token ? `${origin}/choose/${token}` : "");
    const sent = await sendEmail({
      subject: mail.subject, html: mail.html, text: mail.text,
      to: [body.to], cc: body.cc,
      replyTo: process.env.EMAIL_REPLY_TO?.trim() || SIGMA.email,
      attachments: [{ filename: mail.filename, content: pdf, contentType: "application/pdf" }],
    });
    if (!sent.ok) throw new HttpError(502, sent.reason);
    const emailed = [...(prev.emailed ?? []), { to: body.to, cc: body.cc, at: new Date().toISOString(), options: prev.shortlist.length }].slice(-20);
    row = (await saveFlights(body.id, { ...prev, emailed })) ?? current;
  } else if (body.action === "flights-save") {
    const current = await voiceById(body.id);
    if (!current) throw new HttpError(404, "That voice message wasn't found.");
    const prev = flightsOf(current);
    const flights: VoiceFlights = { search: prev?.search ?? null, shortlist: body.shortlist as unknown as ShortlistItem[], ...(prev?.emailed ? { emailed: prev.emailed } : {}) };
    row = await saveFlights(body.id, flights);
    if (!row) throw new HttpError(503, `Sunny's options can't be saved yet. ${FLIGHTS_SQL}`);
  } else {
    const current = await voiceById(body.id);
    if (!current) throw new HttpError(404, "That voice message wasn't found.");
    if (!current.transcript_en) throw new HttpError(409, "This message has no text yet, so there's nothing to read the trip from.");
    const trip = withDateCheck(await readTrip(current.transcript_en, new Date(current.created_at)), current.created_at);
    row = await saveTrip(body.id, trip);
    if (!row) throw new HttpError(503, `Trip details can't be saved yet. ${TRIP_SQL}`);
    // Read again found complete details: search by itself, so Sunny doesn't have to press Search.
    row = await autoFlights(row, trip);
  }

  if (!row) throw new HttpError(404, "That voice message wasn't found.");
  return json({ request: await toView(row) });
});

/* ---------- the customer's choose page (public: the link's secret is the only key) ---------- */

const TOKEN_RE = /^[A-Za-z0-9_-]{24,64}$/;

async function rowForToken(token: string): Promise<{ row: VoiceRow; record: ChoiceRecord }> {
  if (!TOKEN_RE.test(token)) throw new HttpError(404, "This link isn't valid. Ask Sunny to send it again.");
  const row = await voiceByChooseToken(token);
  const record = row && choiceRecordOf(row);
  if (!row || !record?.offered.length) throw new HttpError(404, "This link isn't valid. Ask Sunny to send it again.");
  return { row, record };
}

async function chooseView(token: string): Promise<ChooseView> {
  const { row, record } = await rowForToken(token);
  const first = record.offered[0];
  const from = first.out.legs[0].from, to = first.out.legs[first.out.legs.length - 1].to;
  const trip = tripOf(row);
  const label = (p: { city: string; airport: string } | null | undefined, code: string) => (p?.city && p.airport === code ? `${p.city} (${code})` : code);
  const c = record.chosen;
  return {
    firstName: (properName(row.name).split(" ")[0] || "there"),
    route: `${label(trip?.from, from)} → ${label(trip?.to, to)}`,
    options: record.offered,
    pax: { adults: first.query.adults, children: first.query.children, infants: first.query.infants },
    international: record.offered.some(isInternational),
    contact: { email: c?.contact.email ?? row.email ?? "", phone: c?.contact.phone ?? row.phone ?? "" },
    chosen: c ? { option: c.option, confirmedAt: c.confirmedAt, names: c.passengers.map((p) => `${p.given} ${p.surname}`) } : null,
    locked: choiceLocked(row),
  };
}

async function submitChoice(request: Request, token: string): Promise<{ ok: true; confirmedAt: string }> {
  const { row, record } = await rowForToken(token);
  if (choiceLocked(row)) throw new HttpError(409, "This booking is already being ticketed. Call Sunny to make a change.");
  const body = await parseBody(request, chooseSubmitSchema);
  const item = record.offered[body.option - 1];
  if (!item) throw new HttpError(400, "That option isn't in the list. Choose one of the options shown.");
  if (item.query.depart <= today()) throw new HttpError(409, "This flight date has passed. Call Sunny for new options.");
  const passengers = body.passengers;
  const problem = checkPassengers(item, passengers, today());
  if (problem) throw new HttpError(400, problem);

  const prev = record.chosen;
  const chosen: CustomerChoice = {
    option: body.option, item, passengers, contact: body.contact, notes: body.notes,
    confirmedAt: new Date().toISOString(), ...(prev ? { edits: (prev.edits ?? 0) + 1 } : {}),
  };
  await updateVoice(row.id, { choice: { ...record, chosen } satisfies ChoiceRecord });

  // Tell Sunny (to book) and the customer (a receipt). Best effort: the choice is already saved.
  const origin = originOf(request), logo = `${origin}/sigma-logo.png`;
  const customer = properName(row.name) || "The customer";
  // "Open in the Agent tab" opens this request (with its choice card), not just the newest one.
  const toSunny = choiceForSunny(prev ? `${customer} (changed)` : customer, chosen, `${origin}/?voice=${row.id}`, logo);
  const toCustomer = choiceForCustomer(properName(row.name).split(" ")[0] || "there", chosen, logo);
  const [a, b] = await Promise.all([
    sendEmail(toSunny),
    sendEmail({ ...toCustomer, to: [body.contact.email], replyTo: process.env.EMAIL_REPLY_TO?.trim() || SIGMA.email }),
  ]);
  if (!a.ok) console.warn(`[voice] choice email to Sunny not sent: ${a.reason}`);
  if (!b.ok) console.warn(`[voice] choice receipt to the customer not sent: ${b.reason}`);
  return { ok: true, confirmedAt: chosen.confirmedAt };
}
