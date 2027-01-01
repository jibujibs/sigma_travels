import { requireUser } from "../server/auth.js";
import { generateJson } from "../server/gemini.js";
import { handle, HttpError, json, parseBody } from "../server/http.js";
import { planPrompt } from "../server/prompts.js";
import { normalizePlan } from "../shared/normalize.js";
import { planRequestSchema } from "../shared/schemas.js";
import { currencyForPlace } from "../shared/currency.js";
import { ALL_NEEDS } from "../shared/types.js";
import { duffelPlannerOn } from "../server/duffel.js";
import { applyLive, FX_CODES, homeAirport, liveParts } from "../server/duffelPlanner.js";

export const POST = handle(async (request) => {
  await requireUser(request); // signed-in, approved users only: nothing reaches Gemini otherwise
  const { brief, destination } = await parseBody(request, planRequestSchema);
  let needs = brief.needs ?? ALL_NEEDS;
  // From and To at the same airport (Kochi to a place near Kochi): no flights to show.
  const home = homeAirport(brief.origin);
  if (needs.flights && home && home === destination.airport.toUpperCase()) {
    needs = { ...needs, flights: false };
    if (!needs.hotel && !needs.car && !needs.itinerary) throw new HttpError(400, `You fly from ${home} and ${destination.city} is served by the same airport, so there are no flights to show. Tick Hotel, Rental car or Day-by-day plan.`);
  }
  const currency = currencyForPlace(brief.origin);
  // Live flights, hotels and cars from Duffel when DUFFEL_PLANNER=on: searched while Gemini plans, so the plan isn't slower.
  const live = duffelPlannerOn() && (needs.flights || needs.hotel || needs.car) ? liveParts(brief, destination, needs) : null;
  const fx = live ? { codes: FX_CODES.filter((c) => c !== currency), into: currency } : null;
  // A day-by-day plan is the long part; without it the answer is short.
  const maxOutputTokens = needs.itinerary ? 24576 : 8192;
  const { data, model } = await generateJson(planPrompt(brief, destination, needs, fx), { maxOutputTokens, temperature: 0.6, label: "plan" });
  let plan;
  try {
    // Prices in the currency of the airport the trip starts from (the prompt asks Gemini for it).
    plan = normalizePlan(data, brief.days, needs, currency, false);
  } catch (err) {
    throw new HttpError(502, `Gemini's answer was incomplete (${err instanceof Error ? err.message : "unknown"}). Try again.`);
  }
  if (live) {
    const rates = (data && typeof data === "object" ? (data as { fx?: Record<string, unknown> }).fx : undefined) ?? {};
    plan = applyLive(plan, await live, Object.fromEntries(Object.entries(rates).map(([k, v]) => [k.toUpperCase(), Number(v)])));
  }
  return json({ plan, model });
});
