import { useEffect, useRef, useState, type FormEvent } from "react";
import { ISSUE_KINDS, type LinkEmailPreview, type OpenIssue, type PaymentLink, type PayRail, type PnrHit, type PnrResponse } from "../../shared/booking";
import { api } from "../lib/api";
import { day, dayTime, daysUntil, displayName, isoDay, money, PAX_TYPE, STATUS_WORD, time } from "../lib/booking-format";
import { takePnrLink } from "../lib/voiceLink";

const SAMPLES = ["SGM7QX", "TRV4LM", "SFO2NY", "PAID01"];

const STEPS = ["Find booking", "Payment link", "Email customer", "Customer pays", "Ticket issued"];

const isPnr = (v: string) => /^[A-Z0-9]{6}$/.test(v);

interface Props {
  agentName: string;
}

/**
 * Agent flow for collecting payment on a Sabre booking (Feature 1):
 * find the PNR (or search by name / phone) → choose Stripe or Sabre → payment link → preview the email
 * → Send email → the customer checks and pays (or reports a mistake) → record in Sabre → ticket.
 * Sunny has already checked the booking in Sabre, so there is no checklist here (BR-PNR-04).
 */
export function PnrDesk({ agentName }: Props) {
  void agentName;
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [hits, setHits] = useState<PnrHit[] | null>(null);
  const [data, setData] = useState<PnrResponse | null>(null);
  const [rail, setRail] = useState<PayRail>("stripe");
  const [email, setEmail] = useState("");
  const [creating, setCreating] = useState(false);
  const [linkError, setLinkError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [sabreBusy, setSabreBusy] = useState<"record" | "issue">();
  const [sabreError, setSabreError] = useState<string>();
  const [issues, setIssues] = useState<OpenIssue[]>([]);
  // "Make a new link" hides the current link (by URL) so a late status check can't bring it back.
  const [dismissed, setDismissed] = useState<string>();
  const resultRef = useRef<HTMLDivElement>(null);

  const payment = data?.payment ?? null;
  const paid = !!data && (data.booking.paidInSabre || payment?.status === "paid");
  const current = payment && payment.url !== dismissed ? payment : null;
  const activeLink = current?.status === "sent" ? current : null;
  const pausedLink = current?.status === "paused" ? current : null;
  const ticketed = !!payment?.ticketedAt;
  const step = !data ? 0 : ticketed ? 5 : paid ? 4 : activeLink?.emailedAt ? 3 : activeLink ? 2 : 1;

  /** Problems customers reported from the payment page. */
  // Live Sabre: real PNRs only, so the sample PNR buttons are hidden.
  const [live, setLive] = useState(false);
  async function loadIssues() {
    try { const r = await api.pnr.issues(); setIssues(r.issues); if (r.sabreMode) setLive(r.sabreMode === "live"); } catch { /* keep the last list */ }
  }
  useEffect(() => {
    void loadIssues();
    const id = window.setInterval(loadIssues, 30_000);
    return () => window.clearInterval(id);
  }, []);

  async function open(code: string) {
    setLoading(true);
    setError(undefined);
    setLinkError(undefined);
    setDismissed(undefined);
    setSabreError(undefined);
    try {
      const r = await api.pnr.get(code);
      setData(r);
      setHits(null);
      setRail(r.stripeReady ? "stripe" : "sabre");
      setEmail(r.payment?.customerEmail ?? r.booking.contact.email);
      setTimeout(() => resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
      return true;
    } catch (err) {
      setData(null);
      setError((err as Error).message);
      return false;
    } finally {
      setLoading(false);
    }
  }

  /** A PNR opens the booking; a name or phone number lists the bookings that match (BR-PNR-03). */
  async function search(text: string, e?: FormEvent) {
    e?.preventDefault();
    const v = text.trim();
    setQuery(v);
    if (!v) { setError("Type a PNR, a passenger name or a phone number."); return; }
    const code = v.toUpperCase();
    // Six letters/digits may be a PNR or a name ("SANJAY"): try the PNR first, then search names.
    if (isPnr(code) && (await open(code))) return;
    if (isPnr(code) && /\d/.test(code) && !/^\d+$/.test(code)) return; // a PNR that wasn't found: keep its message
    if (isPnr(code) && live) return; // Sabre: only PNRs can be searched, so keep Sabre's message
    setLoading(true);
    setError(undefined);
    try {
      const r = await api.pnr.search(v);
      setData(null);
      setHits(r.hits);
      if (r.hits.length === 1) await open(r.hits[0].pnr);
    } catch (err) {
      setHits(null);
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  // A link in Sunny's email (?pnr=…) opens that booking.
  useEffect(() => {
    const pnr = takePnrLink();
    if (pnr) { setQuery(pnr); void open(pnr); }
  }, []);

  async function createLink() {
    if (!data) return;
    setCreating(true);
    setLinkError(undefined);
    try {
      const r = await api.pnr.createLink(data.booking.pnr, rail, email);
      setData({ ...data, payment: r.payment });
      void loadIssues(); // a new link replaces a paused one
    } catch (err) {
      setLinkError((err as Error).message);
    } finally {
      setCreating(false);
    }
  }

  /** Write the payment to the Sabre PNR, or issue the tickets. */
  async function sabreAction(action: "record" | "issue") {
    if (!data) return;
    setSabreBusy(action);
    setSabreError(undefined);
    try {
      const r = await api.pnr.sabre(data.booking.pnr, action);
      setData((d) => (d && d.booking.pnr === r.payment.pnr ? { ...d, payment: r.payment } : d));
    } catch (err) {
      setSabreError((err as Error).message);
    } finally {
      setSabreBusy(undefined);
    }
  }

  // While the customer has the link, check every few seconds whether they have paid (or reported a problem).
  const waitingFor = activeLink ? data?.booking.pnr : undefined;
  useEffect(() => {
    if (!waitingFor) return;
    let stopped = false;
    const id = window.setInterval(async () => {
      try {
        const r = await api.pnr.get(waitingFor);
        // Ignore an answer that arrives after the agent moved on (new link, other PNR).
        if (!stopped) setData((d) => (d && d.booking.pnr === waitingFor ? { ...d, payment: r.payment } : d));
        if (!stopped && r.payment?.status === "paused") void loadIssues();
      } catch { /* keep the last known state */ }
    }, 4000);
    return () => { stopped = true; window.clearInterval(id); };
  }, [waitingFor]);

  async function copy(url: string) {
    try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 1800); }
    catch { /* clipboard blocked: the link is visible to select */ }
  }

  const b = data?.booking;

  return (
    <div className="desk">
      <section className="desk-hero" aria-labelledby="desk-h">
        <div>
          <p className="eyebrow">Agent desk · Sabre bookings</p>
          <h1 id="desk-h">Collect payment for a Sabre booking</h1>
          <p className="hint">Find the booking you made in Sabre, create a secure payment link and email it with the itinerary. The customer checks every detail and pays by card. You never handle their card.</p>
        </div>
        <ol className="stepper" aria-label="Progress">
          {STEPS.map((s, i) => (
            <li key={s} className={i < step ? "done" : i === step ? "now" : ""} aria-current={i === step ? "step" : undefined}>
              <span className="dot">{i < step ? "✓" : i + 1}</span>{s}
            </li>
          ))}
        </ol>
        <form className="pnr-form" onSubmit={(e) => search(query, e)}>
          <label className="lbl" htmlFor="pnr">PNR, passenger name or phone number</label>
          <div className="pnr-row">
            <input id="pnr" className={`find${error ? " invalid" : ""}`} value={query} maxLength={60} autoComplete="off" spellCheck={false}
              placeholder="SGM7QX · Aiswarya Biju · 98470 12345" aria-invalid={!!error} aria-describedby={error ? "pnr-err" : "pnr-hint"}
              onChange={(e) => setQuery(e.target.value)} />
            <button className="btn solid big" type="submit" disabled={loading}>{loading ? "Searching…" : "Search"}</button>
          </div>
          {error && <p className="err-text" id="pnr-err" role="alert">{error}</p>}
          {live ? <p className="hint" id="pnr-hint">Connected to Sabre: type the PNR of a booking made in Sabre.</p> : (
          <p className="hint" id="pnr-hint">Sample PNRs for the demo:{" "}
            {SAMPLES.map((s) => <button key={s} type="button" className="chip mono" onClick={() => search(s)}>{s}</button>)}
          </p>)}
        </form>

        {hits && hits.length !== 1 && (
          <div className="hits" aria-live="polite">
            {hits.length === 0 ? <p className="note">No booking matches “{query}”. Check the spelling, or search by PNR.</p> : (
              <>
                <p className="lbl">{hits.length} bookings match “{query}”</p>
                <ul className="hit-list">
                  {hits.map((h) => (
                    <li key={h.pnr}>
                      <button type="button" className="hit" onClick={() => { setQuery(h.pnr); void open(h.pnr); }}>
                        <b className="mono">{h.pnr}</b>
                        <span>{h.passengers.map((n) => displayName(n)).join(", ")}</span>
                        <span className="muted small">{h.route} · {h.depart ? dayTime(h.depart) : ""} · {h.phone}{h.paidInSabre ? " · paid" : ""}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}

        {issues.length > 0 && (
          <div className="issues" role="region" aria-label="Problems reported by customers">
            <p className="lbl"><span className="badge warn">{issues.length}</span> Customer{issues.length > 1 ? "s" : ""} reported a problem · payment paused</p>
            <ul className="hit-list">
              {issues.map((i) => (
                <li key={i.pnr}>
                  <button type="button" className="hit issue-hit" onClick={() => { setQuery(i.pnr); void open(i.pnr); }}>
                    <b className="mono">{i.pnr}</b>
                    <span><b>{ISSUE_KINDS[i.issue.kind]}:</b> {i.issue.message}</span>
                    <span className="muted small">{i.customerEmail} · {new Date(i.issue.at).toLocaleString()}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {b && data && (
        <div className="desk-grid" ref={resultRef}>
          {/* ---------- booking ---------- */}
          <section className="pnr-card" aria-labelledby="pnr-h">
            <header className="pnr-head">
              <div>
                <p className="lbl">Record locator</p>
                <h2 id="pnr-h" className="mono pnr-code">{b.pnr}</h2>
                <p className="hint">Created {dayTime(b.createdAt)} · {data.source === "sample" ? "Sample booking (Sabre access pending)" : "Live from Sabre"}</p>
              </div>
              <div className="badges">
                {paid ? <span className="badge ok">Paid</span> : pausedLink ? <span className="badge warn">Customer reported a problem</span> : <span className="badge warn">Payment due</span>}
                <span className={`badge ${daysUntil(b.ticketingDeadline) <= 2 ? "warn" : ""}`}>Ticket by {dayTime(b.ticketingDeadline)}</span>
              </div>
            </header>

            <h3>Passengers</h3>
            <div className="table-wrap"><table className="pax">
              <thead><tr><th>Name (as in Sabre)</th><th>Type</th><th>Passport</th></tr></thead>
              <tbody>{b.passengers.map((p) => (
                <tr key={p.name}><td className="mono">{p.name}</td><td>{PAX_TYPE[p.type]}</td><td className="mono">{p.passport ? `•••• ${p.passport}` : "—"}</td></tr>
              ))}</tbody>
            </table></div>

            <h3>Itinerary</h3>
            <ol className="segs">
              {b.segments.map((s) => (
                <li key={s.flight + s.depart} className="seg">
                  <div className="seg-date">{day(s.depart)}</div>
                  <div className="seg-route">
                    <span><b className="mono">{time(s.depart)}</b> {s.fromCity} <span className="mono muted">{s.from}</span></span>
                    <span className="seg-line" aria-hidden="true" />
                    <span><b className="mono">{time(s.arrive)}</b> {s.toCity} <span className="mono muted">{s.to}</span>{s.arrive.slice(0, 10) !== s.depart.slice(0, 10) && <sup className="muted"> +1</sup>}</span>
                  </div>
                  <div className="seg-meta">{s.airline} <span className="mono">{s.flight}</span> · {s.cabin} · {s.baggage} · <span className={s.status === "HK" ? "ok-text" : "warn-text"}>{STATUS_WORD[s.status] ?? s.status}</span></div>
                </li>
              ))}
            </ol>

            <h3>Fare</h3>
            <dl className="fare">
              <div><dt>Base fare ({b.passengers.length} passenger{b.passengers.length > 1 ? "s" : ""})</dt><dd className="mono">{money(b.fare.base, b.fare.currency)}</dd></div>
              <div><dt>Taxes and fees</dt><dd className="mono">{money(b.fare.taxes, b.fare.currency)}</dd></div>
              <div className="total"><dt>Total to collect</dt><dd className="mono">{money(b.fare.total, b.fare.currency)}</dd></div>
            </dl>
            <p className="hint"><b>Fare rules:</b> {b.fareRules}</p>
            <p className="hint"><b>Contact:</b> {b.contact.email} · {b.contact.phone}</p>
          </section>

          {/* ---------- actions ---------- */}
          <aside className="desk-side">
            {data.booking.paidInSabre ? (
              <section className="side-card ok-card">
                <h2>Already paid in Sabre</h2>
                <p className="hint">This PNR already has a form of payment. No payment link is needed; it can go straight to ticketing.</p>
              </section>
            ) : payment?.status === "paid" ? (
              <PaidCard payment={payment} demo={data.sabreWrite !== "live"} busy={sabreBusy} error={sabreError} onAction={sabreAction} />
            ) : pausedLink ? (
              <IssueCard payment={pausedLink} onNew={() => setDismissed(pausedLink.url)} />
            ) : activeLink ? (
              <LinkCard payment={activeLink} copied={copied} onCopy={copy} onNew={() => setDismissed(activeLink.url)}
                onSent={(p) => setData((d) => (d && d.booking.pnr === p.pnr ? { ...d, payment: p } : d))} />
            ) : (
              <section className="side-card" aria-labelledby="pay-h">
                <h2 id="pay-h">Payment link</h2>
                <div className="rails" role="radiogroup" aria-label="Payment option">
                  <button type="button" role="radio" aria-checked={rail === "stripe"} className="rail" onClick={() => setRail("stripe")}>
                    <b>Stripe</b><span>Card payment on Stripe's secure page. Lower fees.{data.stripeReady ? "" : " Stripe key not set: demo card page."}</span>
                  </button>
                  <button type="button" role="radio" aria-checked={rail === "sabre"} className="rail" onClick={() => setRail("sabre")}>
                    <b>Sabre</b><span>Sabre payment. Simulated until Sabre API access is set up.</span>
                  </button>
                </div>
                <div className="field">
                  <label className="lbl" htmlFor="cust-email">Customer email</label>
                  <input id="cust-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
                </div>
                <p className="amount-line">Amount <b className="mono">{money(b.fare.total, b.fare.currency)}</b></p>
                <button className="btn solid big wide" disabled={creating || !/^\S+@\S+\.\S+$/.test(email)} onClick={createLink}>
                  {creating ? "Creating link…" : "Create payment link"}
                </button>
                <p className="hint small">The link works for 3 days, and never after the ticketing deadline. You'll see the email before it goes.</p>
                {linkError && <p className="err-text" role="alert">{linkError}</p>}
              </section>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

/** The link exists: preview the email (with the PDF) and send it; then wait for the customer. */
function LinkCard({ payment, copied, onCopy, onNew, onSent }: {
  payment: PaymentLink; copied: boolean; onCopy: (url: string) => void; onNew: () => void; onSent: (p: PaymentLink) => void;
}) {
  const [preview, setPreview] = useState<LinkEmailPreview | null>(null);
  const [canEmail, setCanEmail] = useState(true);
  const [showing, setShowing] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);

  async function openPreview() {
    setErr(undefined);
    setLoadingPreview(true);
    try {
      const r = await api.pnr.emailPreview(payment.pnr);
      setPreview(r.preview);
      setCanEmail(r.canEmail);
      setShowing(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoadingPreview(false);
    }
  }
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (showing && !d.open) d.showModal();
    if (!showing && d.open) d.close();
  }, [showing, preview]);

  async function send() {
    setSending(true);
    setErr(undefined);
    try {
      const r = await api.pnr.sendEmail(payment.pnr);
      onSent(r.payment);
      setShowing(false);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="side-card" aria-labelledby="link-h">
      <h2 id="link-h">{payment.emailedAt ? "Payment link emailed" : "Payment link ready"}</h2>
      {payment.emailedAt ? (
        <>
          <p className="ok-text">✓ Emailed to {payment.customerEmail} · {new Date(payment.emailedAt).toLocaleString()}</p>
          <p className="waiting" role="status"><span className="pulse" aria-hidden="true" /> Waiting for the customer to pay…</p>
        </>
      ) : (
        <p className="hint">Not sent yet. Check the email, then press <b>Send email</b>. You get a copy.</p>
      )}
      <p className="hint small">Pay by {isoDay(payment.expiresAt)} · {money(payment.amount, payment.currency)} · {payment.rail === "stripe" ? "Stripe" : "Sabre"}</p>
      <button className={`btn wide${payment.emailedAt ? "" : " solid big"}`} disabled={loadingPreview} onClick={openPreview}>
        {loadingPreview ? "Loading the email…" : payment.emailedAt ? "Preview and send again" : "Preview email"}
      </button>
      {err && !showing && <p className="err-text" role="alert">{err}</p>}
      <div className="link-box">
        <input readOnly value={payment.url} aria-label="Payment link" onFocus={(e) => e.target.select()} className="mono" />
        <button className="btn" onClick={() => onCopy(payment.url)}>{copied ? "Copied" : "Copy"}</button>
      </div>
      <a className="btn wide" href={payment.url} target="_blank" rel="noopener">Open as customer</a>
      <button className="btn wide" onClick={onNew}>Make a new link</button>

      <dialog ref={dialog} className="mail-dialog" aria-labelledby="mail-h" onClose={() => setShowing(false)}>
        {preview && (
          <div className="mail-wrap">
            <header className="mail-head">
              <h2 id="mail-h">Email to the customer</h2>
              <button className="btn" onClick={() => setShowing(false)} aria-label="Close">✕</button>
            </header>
            <dl className="mail-meta">
              <div><dt>To</dt><dd>{preview.to}</dd></div>
              <div><dt>Cc</dt><dd>{preview.cc.join(", ")} <span className="muted">(your copy)</span></dd></div>
              <div><dt>Subject</dt><dd>{preview.subject}</dd></div>
              <div><dt>Attached</dt><dd>📎 {preview.attachment} <span className="muted">(full itinerary with the change and refund rules)</span></dd></div>
            </dl>
            <iframe className="mail-frame" title="Email preview" sandbox="" srcDoc={preview.html} />
            {!canEmail && <p className="note">Emailing customers needs Gmail (GMAIL_USER and GMAIL_APP_PASSWORD in Vercel). Until then, copy the link instead.</p>}
            {err && <p className="err-text" role="alert">{err}</p>}
            <footer className="mail-foot">
              <button className="btn" onClick={() => setShowing(false)}>Cancel</button>
              <button className="btn solid big" disabled={sending || !canEmail} onClick={send}>{sending ? "Sending…" : "Send email"}</button>
            </footer>
          </div>
        )}
      </dialog>
    </section>
  );
}

/** The customer pressed "Something is wrong" on the payment page: the link is paused (BR-PNR-23/24). */
function IssueCard({ payment, onNew }: { payment: PaymentLink; onNew: () => void }) {
  const issue = payment.issue;
  return (
    <section className="side-card issue-card" aria-labelledby="issue-h">
      <h2 id="issue-h">⚠️ Customer reported a problem</h2>
      <p className="hint">The payment link is paused and can't be paid.</p>
      {issue && (
        <div className="issue-box">
          <p className="lbl">{ISSUE_KINDS[issue.kind]}</p>
          <p>{issue.message}</p>
          <p className="hint small">{payment.customerEmail} · {new Date(issue.at).toLocaleString()}</p>
        </div>
      )}
      <p className="hint">Fix the booking in Sabre, search the PNR again so the changes show, then make a new payment link.</p>
      <button className="btn solid wide" onClick={onNew}>Make a new link</button>
    </section>
  );
}

function PaidCard({ payment, demo, busy, error, onAction }: {
  payment: PaymentLink; demo: boolean; busy?: "record" | "issue"; error?: string; onAction: (a: "record" | "issue") => void;
}) {
  const sabre = payment.sabre;
  const tickets = payment.tickets ?? [];
  return (
    <section className="side-card ok-card" aria-labelledby="paid-h">
      <h2 id="paid-h">✓ Payment received</h2>
      <dl className="fare">
        <div><dt>Amount</dt><dd className="mono">{money(payment.amount, payment.currency)}</dd></div>
        <div><dt>Paid with</dt><dd>{payment.rail === "stripe" ? "Stripe" : "Sabre (demo)"}</dd></div>
        <div><dt>Reference</dt><dd className="mono small">{payment.reference}</dd></div>
        {payment.paidAt && <div><dt>Time</dt><dd>{new Date(payment.paidAt).toLocaleString()}</dd></div>}
      </dl>

      <div className="sabre-step" role="status">
        <h3>Sabre PNR</h3>
        {sabre?.status === "recorded" ? (
          <>
            <p className="ok-text">✓ Payment recorded in the Sabre PNR{demo ? " (demo)" : ""}</p>
            {sabre.remark && <p className="remark mono" aria-label="Remark written to the PNR">{sabre.remark}</p>}
          </>
        ) : sabre?.status === "failed" ? (
          <>
            <p className="warn-text">Couldn't record the payment in Sabre.</p>
            {sabre.error && <p className="hint small">{sabre.error}</p>}
            <button className="btn wide" disabled={!!busy} onClick={() => onAction("record")}>{busy === "record" ? "Trying again…" : "Try again"}</button>
          </>
        ) : (
          <button className="btn wide" disabled={!!busy} onClick={() => onAction("record")}>{busy === "record" ? "Recording…" : "Record payment in Sabre PNR"}</button>
        )}
      </div>

      <div className="sabre-step">
        <h3>Tickets</h3>
        {payment.ticketedAt ? (
          <>
            <p className="ok-text">✓ Tickets issued{demo ? " (demo)" : ""}</p>
            <table className="pax tickets">
              <thead><tr><th>Passenger</th><th>Ticket number</th></tr></thead>
              <tbody>{tickets.map((t) => <tr key={t.number}><td className="mono">{t.passenger}</td><td className="mono">{t.number}</td></tr>)}</tbody>
            </table>
            <p className="hint small">Issued {new Date(payment.ticketedAt).toLocaleString()}</p>
          </>
        ) : (
          <button className="btn solid wide" disabled={sabre?.status !== "recorded" || !!busy} onClick={() => onAction("issue")}>
            {busy === "issue" ? "Issuing tickets…" : "Issue ticket in Sabre"}
          </button>
        )}
      </div>

      {error && <p className="err-text" role="alert">{error}</p>}
      {demo && <p className="hint small">Demo mode: the payment remark and tickets aren't sent to Sabre yet (that step isn't connected).</p>}
    </section>
  );
}
