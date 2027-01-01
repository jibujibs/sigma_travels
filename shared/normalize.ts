import { airportFor } from "./airports.js";
import { needsOf, type Car, type Flight, type Hotel, type Intent, type Needs, type PlanDay, type Recommendation, type Stop, type TripPlan } from "./types.js";

/**
 * The city a request says it flies from, read straight from the words ("from Trivandrum to Dubai",
 * "flight details from trivandrum", "Trivandrum to Dubai"), only when it is a city in our airport list.
 * Doesn't depend on Gemini, so the home airport can't win over what the traveller typed.
 */
export function originFromText(text: string): { city: string; airport: string } | null {
  const t = ` ${text.toLowerCase().replace(/[^a-z\s'-]/g, " ").replace(/\s+/g, " ")} `;
  const tryWords = (words: string[]) => {
    for (let n = Math.min(3, words.length); n >= 1; n--) {
      const city = words.slice(-n).join(" ");
      const code = airportFor(city);
      if (code) return { city: city.replace(/\b\w/g, (c) => c.toUpperCase()), airport: code };
    }
    return null;
  };
  // "from X …": the words right after "from" (1-3 words, longest known city first).
  const from = / from ((?:[a-z'-]+ ){1,3})/.exec(t);
  if (from) {
    const w = from[1].trim().split(" ");
    for (let n = w.length; n >= 1; n--) { const hit = tryWords(w.slice(0, n)); if (hit && hit.city.split(" ").length === n) return hit; }
  }
  // "X to Y": the 1-3 words before the first " to ".
  const to = t.indexOf(" to ");
  if (to > 0) return tryWords(t.slice(0, to).trim().split(" "));
  return null;
}

/**
 * The city a request says it flies TO ("from Dubai to Kochi", "flights to Dubai"), from the words alone and
 * only when it is a city in our airport list. Used when Gemini can't read the request.
 */
export function destinationFromText(text: string): { city: string; country: string; airport: string } | null {
  const t = ` ${text.toLowerCase().replace(/[^a-z\s'-]/g, " ").replace(/\s+/g, " ")} `;
  const m = / to ((?:[a-z'-]+ ){1,3})/.exec(t);
  if (!m) return null;
  const w = m[1].trim().split(" ");
  for (let n = w.length; n >= 1; n--) {
    const city = w.slice(0, n).join(" ");
    const airport = airportFor(city);
    if (airport) return { city: city.replace(/\b\w/g, (c) => c.toUpperCase()), country: "", airport };
  }
  return null;
}

/** An amount under its neutral name ("fare"), or the older "_inr" name used by saved trips. */
const amount = (o: Record<string, unknown>, key: string, fallback = 0) => num(o[key] ?? o[`${key}_inr`], fallback);

/* The model's JSON is untrusted: coerce every field into the shape the UI expects. */

const str = (v: unknown, d = ""): string => (typeof v === "string" ? v.trim() : v == null ? d : String(v));
const num = (v: unknown, d = 0): number => {
  const n = Number(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : d;
};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
export const hhmm = (v: unknown): string => {
  const m = /(\d{1,2}):(\d{2})/.exec(String(v ?? ""));
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : "";
};
const code = (v: unknown): string => str(v).replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase() || "???";
/** A city's airport code: our airport list first (Gemini sometimes writes COC for Kochi or DUB for Dubai), else Gemini's. */
const cityCode = (city: string, v: unknown): string => airportFor(city) || code(v);

export function normalizeRecommendations(raw: unknown): Recommendation[] {
  const list = Array.isArray(raw) ? raw : arr(obj(raw).destinations);
  return list.slice(0, 3).map((x) => {
    const d = obj(x);
    return {
      city: str(d.city, "Destination"),
      country: str(d.country),
      airport: cityCode(str(d.city), d.airport),
      tagline: str(d.tagline),
      why: str(d.why),
      highlights: arr(d.highlights).slice(0, 4).map((h) => str(h)).filter(Boolean),
      weather: str(d.weather),
      visa: str(d.visa),
      flight_time: str(d.flight_time),
      est_total_inr: amount(d, "est_total"),
    };
  });
}

function flights(v: unknown, trustLive: boolean): Flight[] {
  return arr(v).slice(0, 10).map((x) => {
    const f = obj(x);
    return {
      airline: str(f.airline, "Airline"),
      route: str(f.route),
      depart: hhmm(f.depart) || "09:00",
      arrive: hhmm(f.arrive),
      arrive_next_day: f.arrive_next_day === true,
      duration: str(f.duration),
      stops: str(f.stops, "Nonstop"),
      fare_inr: amount(f, "fare"),
      ...(trustLive && f.live === true ? { live: true } : {}),
      ...(trustLive && f.test === true ? { test: true as const } : {}),
    };
  });
}

/** Gemini's reading of the free text. Anything unclear falls back to "no destination, nothing specific". */
export function normalizeIntent(raw: unknown): Intent {
  const r = obj(raw);
  const d = obj(r.destination);
  const city = str(d.city);
  const destination = city ? { city, country: str(d.country), airport: airportFor(city) || str(d.airport).replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase() } : null;
  const o = obj(r.origin);
  const oCity = str(o.city);
  const oCode = str(o.airport).replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase();
  // A from-city without a known airport code can't be used for flights: leave the traveller's own city.
  const origin = oCity && (oCode.length === 3 || airportFor(oCity)) ? { city: oCity, airport: oCode.length === 3 ? oCode : airportFor(oCity) } : null;
  const n = obj(r.needs);
  const needs: Needs = { flights: n.flights === true, hotel: n.hotel === true, car: n.car === true, itinerary: n.itinerary === true };
  const any = needs.flights || needs.hotel || needs.car || needs.itinerary;
  // Suggestions only when the AI clearly says "idea"; when unsure it is "unknown".
  const kind = destination ? "place" : str(r.request_type).toLowerCase() === "idea" ? "idea" : "unknown";
  return { destination, origin, needs: r.specific === true && any ? needs : null, kind };
}

/**
 * needs: what was asked for. When omitted (re-saving an existing plan) it is read from the plan itself.
 * currency: the prices' currency (the From airport's); when omitted it is read from the plan, and plans
 * saved before currencies were added are in rupees.
 */
export function normalizePlan(raw: unknown, days: number, needsIn?: Needs, currencyIn?: string, trustLive = true): TripPlan {
  const p = obj(raw);
  const priceCurrency = (currencyIn || str(p.price_currency) || "INR").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3) || "INR";
  const needs = needsIn ?? needsOf(p as { needs?: Partial<Needs> });
  const d = obj(p.destination);
  const fl = obj(p.flights);
  // live: a Duffel price, kept when a saved plan is re-checked; never taken from Gemini's answer (trustLive false).
  const live = (x: Record<string, unknown>) => (trustLive && x.live === true ? { live: true as const } : {});
  const hotels: Hotel[] = arr(p.hotels).slice(0, 10).map((x) => {
    const h = obj(x);
    return { name: str(h.name, "Hotel"), area: str(h.area), tier: str(h.tier), rate_inr: amount(h, "rate"), why: str(h.why), ...live(h), ...(trustLive && h.test === true ? { test: true as const } : {}) };
  });
  const cars: Car[] = arr(p.cars).slice(0, 10).map((x) => {
    const c = obj(x);
    return {
      name: str(c.name, "Car"), company: str(c.company), seats: Math.round(num(c.seats, 4)),
      daily_inr: amount(c, "daily"), mode: str(c.mode, "Self-drive"), includes: str(c.includes), ...live(c),
      ...(trustLive && c.test === true ? { test: true as const } : {}),
    };
  });
  const planDays: PlanDay[] = arr(p.days).slice(0, days).map((x) => {
    const day = obj(x);
    const stops: Stop[] = arr(day.stops).slice(0, 9).map((y) => {
      const s = obj(y);
      const kind = s.kind === "hotel" || s.kind === "car" ? s.kind : "visit";
      return {
        time: hhmm(s.time), name: str(s.name, "Stop"), note: str(s.note), kind,
        closed: arr(s.closed).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6),
      };
    });
    return { title: str(day.title, "Explore"), stops };
  });
  const plan: TripPlan = {
    needs,
    destination: { city: str(d.city, "Destination"), country: str(d.country), airport: cityCode(str(d.city), d.airport), currency: str(d.currency), summary: str(d.summary) },
    flights: needs.flights ? { outbound: flights(fl.outbound, trustLive), return: flights(fl.return, trustLive) } : { outbound: [], return: [] },
    hotels: needs.hotel ? hotels : [],
    hotel_tax_pct: needs.hotel ? Math.min(40, Math.max(0, Number(p.hotel_tax_pct) || 0)) : 0,
    cars: needs.car ? cars : [],
    car_days: needs.car ? Math.min(days, Math.max(0, Math.round(Number(p.car_days) || 0))) || (needs.itinerary ? 0 : days) : 0,
    car_note: needs.car ? str(p.car_note) : "",
    // When Gemini leaves food out: a modest day's food (₹1,500, or about 20 in other currencies).
    food_per_person_day_inr: needs.itinerary ? amount(p, "food_per_person_day", priceCurrency === "INR" ? 1500 : 20) : 0,
    activities_per_person_inr: needs.itinerary ? amount(p, "activities_per_person") : 0,
    price_currency: priceCurrency,
    days: needs.itinerary ? planDays : [],
    tips: arr(p.tips).slice(0, 6).map((t) => str(t)).filter(Boolean),
  };
  const missing = [
    needs.flights && !plan.flights.outbound.length && "outbound flights",
    needs.flights && !plan.flights.return.length && "return flights",
    needs.hotel && !plan.hotels.length && "hotels",
    needs.car && !plan.cars.length && "cars",
    needs.itinerary && !plan.days.length && "days",
  ].filter(Boolean);
  if (missing.length) throw new Error(`Plan is missing ${missing.join(", ")}`);
  return plan;
}
