# Sabre setup guide (import PNR)

The website is ready to read bookings from Sabre. Until the Sabre credentials are added, nothing changes: **Agent desk → Sabre payments** works with the sample PNRs (`SGM7QX`, `TRV4LM`, `SFO2NY`, `PAID01`).

## What changes when the credentials are added

| | Without credentials (today) | With credentials (`SABRE_MODE=live`) |
|---|---|---|
| Sunny types a PNR | A sample booking | **The real booking from Sabre**: passengers, flights, fare, ticketing deadline, contact, fare rules |
| Label on the booking | "Sample booking (Sabre access pending)" | "Live from Sabre" |
| Search by passenger name or phone | Works (sample bookings) | Not connected yet. Type the PNR |
| Payment link, email, customer pay page | Work with the sample booking | Work with the real booking |
| Payment remark in the PNR, ticket issue | Demo (simulated) | **Still demo.** Not connected in this step |

Clear messages are shown when a PNR isn't in Sabre, when it has no stored fare, when the Sabre sign-in fails and when Sabre doesn't answer.

## Steps

### 1. Ask Sabre for REST API access (Sir or Sunny)

Sabre API access isn't self-service. Ask the agency's **Sabre account manager**:

> Hi, we are Sigma Tours & Travels (PCC: ____). We need **Sabre REST API access** for our agency website, starting with **CERT (test)** credentials. We will use the **Booking Management API, Get Booking** (`/v1/trip/orders/getBooking`) to read our own PNRs. Please create an **EPR for REST APIs** with access to our PCC.

There may be an agreement or a fee. Ask about it before signing.

### 2. What Sabre will give

| Item | Example | Vercel setting |
|---|---|---|
| EPR (API user ID) | `7971` | `SABRE_USER` |
| PCC (Pseudo City Code) | `S1GM` | `SABRE_PCC` |
| EPR password | (secret) | `SABRE_PASSWORD` |
| Domain (usually `AA` for agencies) | `AA` | `SABRE_DOMAIN` (only if Sabre says it isn't `AA`) |
| Environment | CERT first | `SABRE_ENV` = `cert` (default) or `prod` |

**Never paste the password in chat, WhatsApp or email.** Type it straight into Vercel.

### 3. Add them in Vercel

Vercel → the project → **Settings → Environment Variables**. Add these to **Preview** first:

| Name | Value | Type |
|---|---|---|
| `SABRE_MODE` | `live` | Plain |
| `SABRE_USER` | the EPR | **Secret** |
| `SABRE_PCC` | the PCC | **Secret** |
| `SABRE_PASSWORD` | the password | **Secret** |
| `SABRE_ENV` | `cert` | Plain |

- **Never** put `VITE_` in front of these names. A `VITE_` setting is visible in the browser.
- To go back to the sample PNRs, delete `SABRE_MODE` (or set it to anything other than `live`) and redeploy.

For local development, add the same lines to `.env.local` (it is in `.gitignore`, so it never reaches GitHub):

```
SABRE_MODE=live
SABRE_USER=...
SABRE_PCC=...
SABRE_PASSWORD=...
SABRE_ENV=cert
```

### 4. Redeploy

Vercel → **Deployments** → open the latest Preview deployment → **⋯ → Redeploy**. New settings only apply after a redeploy.

### 5. Test (on the Preview link)

1. **Agent desk → Sabre payments.** Under the search box it should say "Connected to Sabre".
2. Sunny makes a **test booking in Sabre CERT** (or uses one Sabre provides) and types its PNR. The booking should show "Live from Sabre". Check the passengers, flights, fare and deadline against Sabre.
3. Type a wrong PNR: you should see "wasn't found in Sabre".
4. Create a payment link and preview the email. **Don't send it to a real customer.**
5. If something looks wrong, check the Vercel logs for lines starting with `[sabre]`, and send me a screenshot. Small fixes are expected at this point.

### To check at final testing

These follow Sabre's Booking Management API spec (version 1.32) and Sabre's own Get Booking sample, but they need real CERT credentials to confirm:
- The sign-in format (`V1:EPR:PCC:AA`, Sabre's token API v2).
- The date and time formats in Sabre's answer.
- That the fare total covers all passengers.
- The error Sabre returns for an unknown PNR.

### 6. Go live (later)

When CERT works, ask Sabre for **production** access. Put the production credentials in Vercel **Production**, set `SABRE_ENV=prod`, and redeploy, but only after "deploy".

## Next step (not in this change)

Writing the payment remark into the PNR and issuing tickets from the website are still demo. They can be connected later with the same credentials (Sabre's `modifyBooking` and `fulfillTickets`), but they change data in Sabre, so they need careful testing in CERT first.

## Files

- `server/sabreLive.ts`: the Sabre sign-in and Get Booking (PNR import).
- `server/sabre.ts`: picks live Sabre or the sample PNRs. Payment remark and tickets stay demo.
- `server/sabre-mock.ts`: the sample PNRs.
- `api/pnr.ts`: the Agent desk's PNR search (no new API file).
