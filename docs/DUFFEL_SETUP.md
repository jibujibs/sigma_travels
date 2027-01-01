# Duffel setup guide

The website is already set up for Duffel. Until a Duffel key is added, nothing changes:

- **Voice requests (Agent desk):** flights come from Google Flights through SerpApi.
- **AI Trip Planner:** flights, hotels and cars are Gemini's estimates.

Once the key is added, Duffel gives **live prices** for flights in both places, and for hotels and rental cars in the planner.

## What changes when the key is added

| Where | Without a key (today) | With the key |
|---|---|---|
| Voice requests: flights | SerpApi (Google Flights) | **Duffel Flights**. SerpApi stays as the backup if a Duffel search fails. |
| Trip Planner: flights | Gemini estimate | **Duffel Flights**, if `DUFFEL_PLANNER=on` |
| Trip Planner: hotels | Gemini estimate | **Duffel Stays**, if `DUFFEL_PLANNER=on` |
| Trip Planner: rental cars | Gemini estimate | **Duffel Cars**, if `DUFFEL_PLANNER=on` |
| Day-by-day plan, food, sights | Gemini | Gemini (no change) |

- Duffel prices are labelled **LIVE PRICE**. Gemini prices are labelled **GEMINI ESTIMATE**. The labels appear on the website, in the PDF, in the email and in the copied text.
- The planner shows the 3 cheapest options first. **Show more** opens up to 10.
- If a Duffel part fails or finds nothing (for example, hotels), only that part falls back to Gemini's estimate. The plan still works.
- Booking is unchanged. Sunny still books in Sabre. Duffel is only used to search.

## Steps

### 1. Create the Duffel account (Sir)

1. Sign up at **duffel.com** with the company email.
2. Start in **Test mode**. It is free, and nothing is booked or charged. Test mode shows Duffel's test airline ("Duffel Airways") and test car supplier ("Duffel Test Drive"), not real prices.

### 2. Get a test access token (Sir)

1. In the Duffel dashboard, open the **Developers** area and create an **access token** in Test mode. The token starts with `duffel_test_`.
2. Keep it private. **Never paste it in chat or email**, and never put it in code.

### 3. Turn on Stays and Cars (Sir)

Flights work on every account. **Stays** (hotels) and **Cars** may need to be turned on for the account. Check the dashboard, and if they aren't available, ask Duffel support to enable them.

### 4. Add the settings in Vercel

Vercel → the project → **Settings → Environment Variables**. Add these to **Preview** first, and to **Production** only after testing:

| Name | Value | Type |
|---|---|---|
| `DUFFEL_ACCESS_TOKEN` | the token from step 2 | **Secret** |
| `DUFFEL_PLANNER` | `on` | Plain |

Rules:
- **Never** put `VITE_` in front of these names. A `VITE_` setting is visible in the browser.
- `DUFFEL_PLANNER` is a separate switch on purpose: each planned trip makes about 5 Duffel searches (flights out, flights back, location, hotels, cars). Set it to `off`, or delete it, to stop the planner using Duffel. Voice requests keep using Duffel as long as the token is there.

For local development, add the same two lines to `.env.local` (it is in `.gitignore`, so it never reaches GitHub):

```
DUFFEL_ACCESS_TOKEN=duffel_test_...
DUFFEL_PLANNER=on
```

### 5. Redeploy

Vercel → **Deployments** → open the latest Preview deployment → **⋯ → Redeploy**. New settings only apply after a redeploy.

### 6. Test (on the Preview link)

1. **Voice request:** open a voice request on the Agent desk and press **Search**. The results should come from Duffel (the link under the results says "Compare on Google Flights").
2. **Trip Planner:** plan a trip (for example, Kochi to Singapore). Flights, Hotel and Rental car should show **LIVE PRICE**. Press **Show more**.
3. **PDF and email:** save the PDF and check the labels.
**Demo cars (test mode only):** set `DUFFEL_DEMO_CARS` = `on` in Vercel, **Preview only**. When test mode finds no cars in the trip's city, the planner shows Duffel's test cars from Duffel's test location, tagged **DUFFEL TEST DATA** with a note that they aren't real prices. This is for showing the integration to management. **Delete this setting before adding a live token.**

**What test mode can show (found in testing):**
- **Flights:** any route. Results include "Duffel Airways", Duffel's test airline, with test prices.
- **Cars:** Duffel's test cars ("Duffel Test Drive") exist only at Duffel's test location, Henderson Island. A real city such as Singapore finds nothing, so the planner shows Gemini's estimate for the car. Real cars appear with a live token.
- **Hotels:** need Stays enabled on the account. Until then, Duffel answers 403 and the planner shows Gemini's estimate.

4. If a part shows **GEMINI ESTIMATE** instead, Duffel didn't return that part. Check the Vercel logs for lines starting with `[duffel planner]`.

### To check at final testing

These follow Duffel's official SDK, but they need a real test token to confirm:
- The search radius for hotels and cars (set to 10 km around the city or airport).
- That a hotel's total price covers every room and night (the website divides it into a per-room, per-night rate).
- **Currency:** Duffel answers in the account's currency. If that differs from the trip's currency (for example, a USD account and a trip from Kochi in INR), the website converts with Gemini's exchange rate, given with the plan (no extra AI call). Setting the account currency to match most customers avoids conversion.
- **SerpApi:** decide whether to keep it as the backup or remove it.

### 7. Go live (later, Sir)

For real prices, Duffel needs company verification and billing details. Then create a **live** token (starts with `duffel_live_`), replace `DUFFEL_ACCESS_TOKEN` in Vercel **Production**, and redeploy. Check Duffel's pricing for search and booking fees before going live.

## Files

- `server/duffel.ts`: the Duffel connection and voice-request flight search.
- `server/flights.ts`: voice-request flight search (Duffel first, SerpApi as the backup).
- `server/duffelPlanner.ts`: planner flights, hotels and cars from Duffel.
- `api/plan.ts`: runs the Duffel searches while Gemini plans the trip, so planning isn't slower.
