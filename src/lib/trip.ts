import { needsOf, type Needs, type Stop, type TripBrief, type TripPlan } from "../../shared/types";
import { addDays, originCode, parseISO, planCur } from "./format";
import { money } from "../../shared/currency";

export type FoodStyle = "street" | "mid" | "fine";
export interface Selection { out: number; ret: number; hotel: number; car: number }
export interface PlanState { brief: TripBrief; plan: TripPlan; sel: Selection; carOn: boolean; food: FoodStyle }

export const FOOD_LABEL: Record<FoodStyle, string> = { street: "Street & local", mid: "Mixed", fine: "Fine dining" };
const FOOD_X: Record<FoodStyle, number> = { street: 0.6, mid: 1, fine: 2.2 };

/** src: the stop's place in the plan day, for Gemini's own stops (flights added from the chosen fares have none). */
export interface BuiltStop extends Stop { isClosed: boolean; src?: number }
export interface BuiltDay { title: string; date: Date; stops: BuiltStop[]; warn: number }

/** What this plan contains (old saved trips have everything). */
export const planNeeds = (s: PlanState): Needs => needsOf(s.plan);

/** Trip length in days: the day-by-day plan when there is one, else the days chosen on the form. */
export function tripLength(s: PlanState): number {
  return planNeeds(s).itinerary && s.plan.days.length ? s.plan.days.length : Math.max(1, s.brief.days);
}

export const NEED_LABEL: Record<keyof Needs, string> = { flights: "Flights", hotel: "Hotel", car: "Rental car", itinerary: "Day-by-day plan" };
export const needsList = (n: Needs) => (Object.keys(NEED_LABEL) as (keyof Needs)[]).filter((k) => n[k]).map((k) => NEED_LABEL[k]);

const mins = (t: string) => { const m = /^(\d{2}):(\d{2})$/.exec(t); return m ? +m[1] * 60 + +m[2] : -1; };

/** Home airport code: "(TRV)" typed by the user, else the origin of Gemini's outbound route, else the first letters. */
export function homeCode(plan: TripPlan, origin: string): string {
  const typed = /\(([A-Za-z]{3})\)/.exec(origin);
  if (typed) return typed[1].toUpperCase();
  const route = /^\s*([A-Z]{3})\b/.exec(plan.flights.outbound[0]?.route ?? "");
  return route ? route[1] : originCode(origin);
}

/** Default return flight: the earliest one leaving at least 2 h after the last activity of the final day. */
export function bestReturn(plan: TripPlan): number {
  const last = plan.days[plan.days.length - 1];
  const lastStop = Math.max(-1, ...(last?.stops ?? []).map((s) => mins(s.time)));
  const opts = plan.flights.return.map((f, i) => ({ i, t: mins(f.depart) }));
  const ok = opts.filter((o) => o.t >= lastStop + 120).sort((a, b) => a.t - b.t);
  if (ok.length) return ok[0].i;
  return opts.sort((a, b) => b.t - a.t)[0]?.i ?? 0;
}

/** The plan without one of a day's stops (the traveller doesn't want to go there). */
export function removeStop(s: PlanState, day: number, src: number): PlanState {
  const days = s.plan.days.map((d, i) => (i === day ? { ...d, stops: d.stops.filter((_, k) => k !== src) } : d));
  return { ...s, plan: { ...s.plan, days } };
}

/** Puts a removed stop back where it was (Undo). */
export function restoreStop(s: PlanState, day: number, src: number, stop: Stop): PlanState {
  const days = s.plan.days.map((d, i) => (i === day ? { ...d, stops: [...d.stops.slice(0, src), stop, ...d.stops.slice(src)] } : d));
  return { ...s, plan: { ...s.plan, days } };
}

export function picks(s: PlanState) {
  const p = s.plan;
  return {
    out: p.flights.outbound[s.sel.out] ?? p.flights.outbound[0],
    ret: p.flights.return[s.sel.ret] ?? p.flights.return[0],
    hotel: p.hotels[s.sel.hotel] ?? p.hotels[0],
    car: p.cars[s.sel.car] ?? p.cars[0],
  };
}

/** Plan days + the chosen flights, with {hotel}/{car} tokens swapped for the chosen options. */
export function buildDays(s: PlanState): BuiltDay[] {
  const { plan, brief } = s;
  if (!planNeeds(s).itinerary) return [];
  const { out, ret, hotel, car } = picks(s);
  const useCar = s.carOn && !!car;
  const start = parseISO(brief.start);
  const carLabel = car ? car.name + (car.company ? " · " + car.company : "") : "rental car";
  const sub = (t: string) => t.replace(/\{hotel\}/g, hotel?.name ?? "your hotel").replace(/\{car\}/g, carLabel);
  const flightNote = (f: typeof out) => [f.stops, f.duration, f.arrive ? `lands ${f.arrive}${f.arrive_next_day ? " (+1 day)" : ""}` : ""].filter(Boolean).join(" · ");
  const dest = plan.destination.airport, home = homeCode(plan, brief.origin);

  return plan.days.map((d, i) => {
    const stops: (Stop & { src?: number })[] = d.stops
      .map((x, src) => ({ ...x, src }))
      .filter((x) => useCar || x.kind !== "car")
      .map((x) => ({ ...x, kind: x.kind || "visit", name: sub(x.name), note: sub(x.note || "") }));
    if (i === 0 && out) stops.unshift({ time: out.depart, kind: "flight", name: `${out.airline} · ${out.route || home + " → " + dest}`, note: flightNote(out), closed: [] });
    if (i === plan.days.length - 1 && ret) stops.push({ time: ret.depart, kind: "flight", name: `${ret.airline} · ${ret.route || dest + " → " + home}`, note: flightNote(ret), closed: [] });
    const date = addDays(start, i);
    const dow = date.getUTCDay();
    // Keep the day in time order (Gemini's stops and the chosen flight can interleave).
    const built = stops
      .map((x, k) => ({ ...x, isClosed: x.closed.includes(dow), k }))
      .sort((a, b) => (mins(a.time) < 0 || mins(b.time) < 0 ? a.k - b.k : mins(a.time) - mins(b.time) || a.k - b.k))
      .map(({ k: _k, ...x }) => x);
    return { title: d.title, date, stops: built, warn: built.filter((x) => x.isClosed).length };
  });
}

export type PriceSource = "live" | "test" | "ai";
export const SOURCE_LABEL: Record<PriceSource, string> = { live: "Live price", test: "Duffel test data", ai: "Gemini estimate" };
export const sourceOf = (...items: ({ live?: boolean; test?: boolean } | undefined)[]): PriceSource =>
  items.length && items.some((x) => x?.test) ? "test" : items.length && items.every((x) => x?.live) ? "live" : "ai";
const src = sourceOf;

/** The fine print under the quote: says where each price comes from, so test data is never read as a real fare. */
export function priceNote(lines: { label: string; src?: PriceSource }[]): string {
  const of = (s: PriceSource) => lines.filter((l) => l.src === s).map((l) => l.label.toLowerCase().replace("sights and activities", "sights"));
  const join = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : xs[0] ?? "");
  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const live = of("live"), test = of("test"), ai = of("ai");
  if (!live.length && !test.length) return "Prices are Gemini's estimates from general knowledge, not live fares. Check availability before booking.";
  const parts = [
    live.length ? `${cap(join(live))}: live Duffel prices, which can change.` : "",
    test.length ? `${cap(join(test))}: Duffel test data, not real prices.` : "",
    ai.length ? `${cap(join(ai))}: Gemini's estimates.` : "",
  ].filter(Boolean);
  return `${parts.join(" ")} Check availability before booking.`;
}

/**
 * Days the rental car is priced for. A Duffel car's daily price is its total over the rental (pick-up on day 1,
 * drop-off on the last day: days - 1), so it is priced for exactly that. Gemini's car: its car_days, or the whole
 * trip when Gemini said 0 but the traveller chose Include.
 */
export function carDays(s: PlanState): number {
  const len = tripLength(s);
  if (picks(s).car?.live) return Math.max(1, len - 1);
  return s.plan.car_days > 0 ? s.plan.car_days : len;
}

export interface QuoteLine {
  label: string; value: number; why: string;
  /** Where the price comes from: "live" = Duffel ("Live price"), "ai" = Gemini's estimate ("Gemini estimate"). */
  src?: PriceSource;
}
export function price(s: PlanState) {
  const { plan, brief } = s;
  const m = (n: number) => money(n, planCur(plan));
  const { out, ret, hotel, car } = picks(s);
  const n = planNeeds(s), len = tripLength(s);
  const pax = brief.pax, rooms = Math.ceil(pax / 2), nights = Math.max(1, len - 1);
  const lines: QuoteLine[] = [];
  if (n.flights && out && ret) lines.push({ label: "Flights", value: (out.fare_inr + ret.fare_inr) * pax, why: `${m(out.fare_inr)} + ${m(ret.fare_inr)} × ${pax} adult${pax > 1 ? "s" : ""}`, src: src(out, ret) });
  // A live (Duffel) hotel price already includes taxes; Gemini's estimate is before tax.
  const tax = hotel?.live ? 0 : plan.hotel_tax_pct / 100;
  if (n.hotel && hotel) lines.push({ label: "Hotel", value: hotel.rate_inr * rooms * nights * (1 + tax), why: `${m(hotel.rate_inr)} × ${rooms} room${rooms > 1 ? "s" : ""} × ${nights} night${nights > 1 ? "s" : ""}${hotel.live ? " · taxes included" : tax ? ` + ${plan.hotel_tax_pct}% tax` : ""}`, src: src(hotel) });
  const cd = carDays(s);
  if (n.car && s.carOn && car) lines.push({ label: "Rental car", value: car.daily_inr * cd, why: `${m(car.daily_inr)} × ${cd} day${cd > 1 ? "s" : ""} · ${car.mode}`, src: src(car) });
  if (n.itinerary) {
    const food = plan.food_per_person_day_inr * FOOD_X[s.food];
    lines.push({ label: "Food", value: food * len * pax, why: `${m(food)} per person per day`, src: "ai" });
    if (plan.activities_per_person_inr) lines.push({ label: "Sights and activities", value: plan.activities_per_person_inr * pax, why: `${m(plan.activities_per_person_inr)} per person`, src: "ai" });
  }
  const total = lines.reduce((a, l) => a + l.value, 0);
  return { lines, total, perPerson: total / pax, rooms, nights, car, carTooSmall: n.car && s.carOn && !!car && pax > car.seats };
}
