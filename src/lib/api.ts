import type { IssueKind, LinkEmailPreview, ManageView, OpenIssue, PaymentLink, PayRail, PayView, PnrHit, PnrResponse } from "../../shared/booking";
import type { IntentResponse, PlanResponse, RecommendResponse, Recommendation, TripBrief, TripPlan } from "../../shared/types";
import type { PriceAlert } from "../../shared/priceAlert";
import type { VoiceCheck, VoiceRequest, VoiceStatus, VoiceTrip } from "../../shared/voice";
import type { ChooseView, ChooseSubmit } from "../../shared/choose";
import type { FlightOption, FlightQuery, ShortlistItem } from "../../shared/flights";
import { dropSession, getAccessToken } from "./auth";
import type { PlanState } from "./trip";

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    // Every call carries the Google sign-in token; the server refuses calls without it.
    const token = await getAccessToken();
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new Error("Couldn't reach the server. Is `npm run dev` running?");
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    if (res.status === 401) dropSession(); // signed out or expired: the app shows the sign-in page
    if (data.error) throw new ApiError(res.status, data.error);
    if (res.status === 504) throw new ApiError(504, "The server timed out waiting for Gemini. Try again, or choose fewer days.");
    throw new ApiError(res.status, `Request failed (${res.status}). Try again.`);
  }
  return data as T;
}

const post = <T,>(path: string, body: unknown, signal?: AbortSignal) => request<T>("POST", path, body, signal);
const q = (o: Record<string, string>) => new URLSearchParams(o).toString();

export interface TripSummary {
  id: string;
  created_at: string;
  total: number;
  /** Currency of total; older trips were saved in rupees. */
  currency?: string;
  criteria: TripBrief;
  destination?: { city?: string; country?: string; airport?: string } | null;
}
export interface SavedTrip extends TripSummary {
  segments: { plan: TripPlan; sel: PlanState["sel"]; carOn: boolean; food: PlanState["food"] };
}
export interface AlertCheck { alert: PriceAlert; price: number | null; within: boolean; emailed: boolean; reason?: string }
export interface ChatMsg { role: "user" | "assistant"; content: string }

export interface Profile { email: string; name: string; avatar: string; homeAirport: string }

export const api = {
  pnr: {
    get: (pnr: string) => request<PnrResponse>("GET", `/api/pnr?${q({ pnr })}`),
    createLink: (pnr: string, rail: PayRail, email: string) => post<{ payment: PaymentLink }>("/api/paylink", { pnr, rail, email }),
    /** Bookings by passenger name or phone number. */
    search: (text: string) => request<{ hits: PnrHit[] }>("GET", `/api/pnr?${q({ q: text })}`),
    /** Links customers paused with "Something is wrong". ready = false until the BR5 SQL has been run. */
    issues: () => request<{ issues: OpenIssue[]; ready: boolean }>("GET", "/api/pnr?issues=1"),
    /** The customer email as it will go, before Send email. */
    emailPreview: (pnr: string) => request<{ preview: LinkEmailPreview; canEmail: boolean }>("GET", `/api/paylink?${q({ pnr })}`),
    sendEmail: (pnr: string) => post<{ payment: PaymentLink }>("/api/paylink", { action: "send", pnr }),
    /** Write the payment to the Sabre PNR ("record") or issue the tickets ("issue"). */
    sabre: (pnr: string, action: "record" | "issue") => post<{ payment: PaymentLink }>("/api/pnr", { pnr, action }),
  },
  /** The customer's choose page (public link from the flight-options email). */
  choose: {
    view: (token: string) => request<ChooseView>("GET", `/api/voice?${q({ choose: token })}`),
    submit: (token: string, body: ChooseSubmit) => request<{ ok: true; confirmedAt: string }>("POST", `/api/voice?${q({ choose: token })}`, body),
  },
  pay: {
    view: (token: string) => request<PayView>("GET", `/api/pay?${q({ token })}`),
    checkout: (token: string) => post<{ url: string }>("/api/pay", { action: "checkout", token }),
    confirm: (token: string, sessionId: string) => post<PayView>("/api/pay", { action: "confirm", token, sessionId }),
    demoPay: (token: string, last4: string) => post<PayView>("/api/pay", { action: "demo-pay", token, last4 }),
    report: (token: string, kind: IssueKind, message: string) => post<PayView>("/api/pay", { action: "report", token, kind, message }),
  },
  booking: {
    find: (pnr: string, email: string) => post<ManageView>("/api/booking", { pnr, email }),
  },
  alerts: {
    list: () => request<{ alerts: PriceAlert[] }>("GET", "/api/trips?alerts=1"),
    create: (a: { email: string; origin: string; destination: { city: string; country: string; airport: string }; depart: string; days: number; adults: number; budget: number; currency: string; price: number | null }) =>
      request<{ alert: PriceAlert }>("PATCH", "/api/trips", { action: "alert-create", ...a }),
    check: (id: string) => request<AlertCheck>("PATCH", "/api/trips", { action: "alert-check", id }),
    test: (id: string) => request<AlertCheck>("PATCH", "/api/trips", { action: "alert-test", id }),
    stop: (id: string) => request<{ alert: PriceAlert }>("PATCH", "/api/trips", { action: "alert-stop", id }),
  },
  voice: {
    send: (m: { name: string; phone: string; email: string; audio: string; mime: string; seconds: number; replaces?: string }) =>
      post<VoiceCheck>("/api/voice", m),
    answer: (id: string, answers: { from: string; to: string; date: string }, replace = false) => request<VoiceCheck>("PATCH", "/api/voice", { id, action: "answer", answers, replace }),
    confirm: (id: string) => request<VoiceCheck>("PATCH", "/api/voice", { id, action: "confirm" }),
    list: () => request<{ requests: VoiceRequest[] }>("GET", "/api/voice"),
    get: (id: string) => request<{ request: VoiceRequest }>("GET", `/api/voice?id=${encodeURIComponent(id)}`),
    setStatus: (id: string, status: VoiceStatus) => request<{ request: VoiceRequest }>("PATCH", "/api/voice", { id, status }),
    saveTrip: (id: string, trip: VoiceTrip) => request<{ request: VoiceRequest }>("PATCH", "/api/voice", { id, action: "save-trip", trip }),
    readTrip: (id: string) => request<{ request: VoiceRequest }>("PATCH", "/api/voice", { id, action: "read-trip" }),
    retry: (id: string) => request<{ request: VoiceRequest }>("PATCH", "/api/voice", { id, action: "retry" }),
    searchFlights: (id: string, query: FlightQuery) => request<{ request: VoiceRequest }>("PATCH", "/api/voice", { id, action: "flights-search", query }),
    returnFlights: (id: string, query: FlightQuery, token: string) => request<{ returns: FlightOption[] }>("PATCH", "/api/voice", { id, action: "flights-return", query, token }),
    saveShortlist: (id: string, shortlist: ShortlistItem[]) => request<{ request: VoiceRequest }>("PATCH", "/api/voice", { id, action: "flights-save", shortlist }),
    emailPdf: (id: string, mail: { to: string; cc: string[]; note: string; pdf: string }) => request<{ request: VoiceRequest }>("PATCH", "/api/voice", { id, action: "email-pdf", ...mail }),
  },
  profile: {
    get: (guestId: string) => request<Profile>("GET", `/api/profile?${q({ guestId })}`),
    setHomeAirport: (homeAirport: string) => request<{ homeAirport: string }>("PUT", "/api/profile", { homeAirport }),
  },
  intent: (idea: string, origin: string, signal?: AbortSignal) => post<IntentResponse>("/api/intent", { idea, origin }, signal),
  recommend: (brief: TripBrief, signal?: AbortSignal) => post<RecommendResponse>("/api/recommend", { brief }, signal),
  plan: (brief: TripBrief, d: Pick<Recommendation, "city" | "country" | "airport">, signal?: AbortSignal) =>
    post<PlanResponse>("/api/plan", { brief, destination: { city: d.city, country: d.country, airport: d.airport } }, signal),
  trips: {
    list: (guestId: string) => request<{ trips: TripSummary[] }>("GET", `/api/trips?${q({ guestId })}`),
    get: (guestId: string, id: string) => request<{ trip: SavedTrip }>("GET", `/api/trips?${q({ guestId, id })}`),
    save: (guestId: string, s: PlanState, total: number) =>
      post<{ id: string; createdAt: string }>("/api/trips", { guestId, brief: s.brief, plan: s.plan, sel: s.sel, carOn: s.carOn, food: s.food, total }),
    remove: (guestId: string, id: string) => request<{ ok: true }>("DELETE", `/api/trips?${q({ guestId, id })}`),
    email: (m: { subject: string; text: string; filename: string; pdf: string; extra: string[]; note: string }) =>
      request<{ sentTo: string[]; at: string }>("PATCH", "/api/trips", { action: "email", ...m }),
  },
  chat: {
    history: (guestId: string, threadId: string) => request<{ messages: ChatMsg[]; saved: boolean }>("GET", `/api/chat?${q({ guestId, threadId })}`),
    send: (body: { guestId: string; threadId: string; message: string; context: string; history: ChatMsg[] }) =>
      post<{ reply: string; model: string; saved: boolean }>("/api/chat", body),
  },
};
