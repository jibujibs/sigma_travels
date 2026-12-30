# Duffel: status and next steps

Last updated: 30-12-2026. Read this first when picking up the Duffel work.

## Done (all on Preview only, nothing merged)

| # | What | Result |
|---|---|---|
| 1 | Duffel **test** account ("Aiswarya's Team"); `DUFFEL_ACCESS_TOKEN` (Secret) and `DUFFEL_PLANNER=on` added in Vercel, **Preview only** | Done |
| 2 | Flights from Duffel in the voice assistant and the trip planner | Working (test data) |
| 3 | Place lookup fix: `/places/suggestions` needs `query=`, not `name=` (Duffel answered 422) | Fixed, `df1a5c6` |
| 4 | Logs show how many results each Duffel search returned, or "found nothing" | Done |
| 5 | 403 message now says "product not enabled", not "token rejected" | Done, `fc55ea6` |
| 6 | Demo cars: `DUFFEL_DEMO_CARS=on` (Config, Preview only) shows Duffel test cars tagged **DUFFEL TEST DATA** when a city has none | Working, `4469a03` |
| 7 | Include-car fix: an included car is priced even when Gemini said 0 days | Done, `4469a03` |
| 8 | Rental car ticked in "What you need" → plan starts with the car included | Done, `12d3c9b` |
| 9 | Email to Duffel support: enable Stays, test car locations, live-mode requirements | Sent 30-12-2026, waiting for a reply |

Branch chain: `preview/sabre-ready` → `preview/duffel-demo-cars` (latest preview: https://sigma-travels-myrzmq2qi-jibs4.vercel.app).

## Test mode vs live

Test mode prices are **not real** ("Duffel Airways" is a fake airline; demo cars are Duffel test data). Never send them to customers.

| Part | Test mode now | With a live token |
|---|---|---|
| Flights | Duffel test data | Real prices. Needs only the live token |
| Cars | No cars in real cities; demo cars when `DUFFEL_DEMO_CARS=on` | Real cars and prices (LIVE PRICE), if Cars is enabled in live mode |
| Hotels (Stays) | 403: Stays not enabled | Real hotels and prices (taxes included), once Duffel enables Stays |

No code change is needed to go live.

## Going live checklist

1. Duffel live account in Sigma's name (Sigma email, billing); Sir invites Aiswarya as a team member.
2. Duffel enables Stays and Cars in live mode.
3. Vercel: **delete `DUFFEL_DEMO_CARS`**, replace `DUFFEL_ACCESS_TOKEN` with the live token, redeploy.
4. Final test: hotel prices, currency, car search radius.
5. Decide whether to keep SerpApi as the backup.

## Waiting on

- Duffel support's reply (Stays, test car location, live requirements). If they name another test car location, update `TEST_CARS_AT` in `server/duffelPlanner.ts`.
- Seniors: booking option A (request booking) or B (real booking). Doc: "Sigma Travels: Trip Planner Booking Options".

## Offered, not yet approved

- Quote footer text that matches the price tags (site + PDF).
- Return flight default: prefer cheapest or nonstop (`bestReturn` in `src/lib/trip.ts`).
- Day 1: no activities before the flight lands.
- PNR desk: old "No booking matches" note stays after a later search.

## Before deploying to production

- Run `supabase/payment_links_br5.sql` first.
- Never add `DUFFEL_DEMO_CARS` to Production.
- Merge only when Aiswarya says "deploy" (`git merge --no-ff`).
