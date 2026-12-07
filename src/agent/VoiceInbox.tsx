import { useCallback, useEffect, useRef, useState } from "react";
import { VOICE_STATUSES, type VoiceRequest, type VoiceStatus, type VoiceTrip } from "../../shared/voice";
import { api } from "../lib/api";
import { peekVoiceLink, takeVoiceLink } from "../lib/voiceLink";
import { VoiceFlights } from "./VoiceFlights";
import { ChoiceCard } from "./ChoiceCard";
import { VoiceTripBox } from "./VoiceTripBox";

const STATUS_LABEL: Record<VoiceStatus, string> = { new: "New", contacted: "Contacted", ticketed: "Ticketed", closed: "Closed" };
const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const tel = (p: string) => `tel:${p.replace(/[^\d+]/g, "")}`;

/**
 * Agent tab: voice messages customers left for Sunny, newest first.
 * Listen, read what they said (with an English version), call or email them back, and track the status.
 */
/** Kept between visits to the Agent tab (and in sessionStorage across reloads), so the list shows at once
 * while fresh data loads in the background. Details (flights, recording link) are kept per request in memory. */
const LIST_KEY = "sigma-voice-list";
let listCache: VoiceRequest[] | null = (() => {
  try { const t = sessionStorage.getItem(LIST_KEY); return t ? (JSON.parse(t) as VoiceRequest[]) : null; } catch { return null; }
})();
const detailCache = new Map<string, { v: VoiceRequest; key: string }>();
/** Changes whenever the request needs reloading in full: text read, trip changed, a search saved, status… */
const keyOf = (v: VoiceRequest) => [v.processing, v.searching, v.english, v.status, v.error ?? "", JSON.stringify(v.trip),
  v.flightsAt ?? v.flights?.search?.at ?? v.flights?.note ?? "", v.chosenAt ?? v.choice?.confirmedAt ?? ""].join("|");

export function VoiceInbox({ onOpenPlanner, onNewCount }: { onOpenPlanner: (trip: VoiceTrip, from: string) => void; onNewCount?: (n: number) => void }) {
  const [items, setItemsRaw] = useState<VoiceRequest[] | null>(listCache);
  const setItems = useCallback((next: VoiceRequest[] | null | ((xs: VoiceRequest[] | null) => VoiceRequest[] | null)) => {
    setItemsRaw((xs) => {
      const v = typeof next === "function" ? next(xs) : next;
      listCache = v;
      try { if (v) sessionStorage.setItem(LIST_KEY, JSON.stringify(v.map((x) => (x.light ? x : { ...x, flights: null, audioUrl: null, light: true })))); } catch { /* full or blocked: memory only */ }
      return v;
    });
  }, []);
  const [, bump] = useState(0);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<string>();
  /** True once the list has come from the server (not only from the copy kept in the browser). */
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const r = await api.voice.list();
      setItems(r.requests);
      setLoaded(true);
      setError(undefined);
    } catch (e) {
      if (!quiet) setError((e as Error).message);
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [setItems]);

  // Load now, then look for new messages every 30 seconds, or every 4 seconds while a voice is being turned into text
  // or its flights are being searched, so the Top 3 appears by itself.
  const busyText = items?.some((x) => x.processing || x.searching) ?? false;
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const id = window.setInterval(() => void load(true), busyText ? 4_000 : 30_000);
    return () => window.clearInterval(id);
  }, [load, busyText]);

  async function retry(id: string) {
    setSaving(id);
    setItems((xs) => xs?.map((x) => (x.id === id ? { ...x, processing: true, error: undefined } : x)) ?? null);
    try {
      const { request } = await api.voice.retry(id);
      update(request);
    } catch (e) {
      setError((e as Error).message);
      void load(true);
    } finally {
      setSaving(undefined);
    }
  }

  async function setStatus(id: string, status: VoiceStatus) {
    setSaving(id);
    try {
      const { request } = await api.voice.setStatus(id, status);
      update(request);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(undefined);
    }
  }

  // The newest request opens by itself; earlier ones stay folded in the list until Sunny asks.
  // A new request from a customer opens in its place and folds the earlier list away again.
  const [showEarlier, setShowEarlier] = useState(false);
  const [openId, setOpenId] = useState<string>();
  const newestId = items?.[0]?.id;
  useEffect(() => { setShowEarlier(false); setOpenId(newestId); }, [newestId]);

  // A link from Sunny's email (?voice=<id>) opens that request, even when it is under Earlier requests.
  // Declared after the effect above, so it wins on the first load. Once opened, the newest-first rule applies again.
  const [wanted, setWanted] = useState<string | null>(() => peekVoiceLink());
  /** The linked request when it is older than the list the server sends (the latest 50): shown at the end. */
  const [extra, setExtra] = useState<VoiceRequest | null>(null);
  useEffect(() => {
    if (!wanted || !items || !loaded) return;
    takeVoiceLink(); // used up: a Refresh or a later visit opens the newest again
    if (items.some((x) => x.id === wanted)) {
      setOpenId(wanted);
      setShowEarlier(wanted !== items[0]?.id);
      setWanted(null);
      return;
    }
    setWanted(null);
    api.voice.get(wanted).then(({ request }) => {
      detailCache.set(request.id, { v: request, key: keyOf(request) });
      setExtra(request);
      setOpenId(request.id);
      setShowEarlier(true);
    }).catch(() => setError("The request in that email link wasn't found. It may have been deleted."));
  }, [wanted, items, loaded]);
  const list = items && extra && !items.some((x) => x.id === extra.id) ? [...items, extra] : items;

  const open = list?.find((x) => x.id === openId) ?? list?.[0];
  const earlier = list?.slice(1) ?? [];
  const fresh = items?.filter((x) => x.status === "new").length ?? 0;
  useEffect(() => { onNewCount?.(fresh); }, [fresh, onNewCount]);
  const update = (r: VoiceRequest) => {
    detailCache.set(r.id, { v: r, key: keyOf(r) });
    setItems((xs) => xs?.map((x) => (x.id === r.id ? r : x)) ?? null);
    setExtra((e) => (e?.id === r.id ? r : e));
  };

  // The open request in full (flights + recording link): loaded when it opens, and again only when it changes.
  const openKey = open ? keyOf(open) : "";
  useEffect(() => {
    if (!open || open.processing || !open.light) return; // a full entry (after Sunny's own change) needs no reload
    const have = detailCache.get(open.id);
    if (have && have.key === openKey) return;
    let gone = false;
    api.voice.get(open.id).then(({ request }) => {
      if (gone) return;
      detailCache.set(request.id, { v: request, key: openKey });
      bump((n) => n + 1);
    }).catch((e) => { if (!gone) setError((e as Error).message); });
    return () => { gone = true; };
  }, [open?.id, openKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // While a newer version loads, keep showing the flights already loaded, with the list's latest text, trip and status.
  const cachedOpen = open ? detailCache.get(open.id) : undefined;
  const shownOpen = !open ? undefined : open.processing || !cachedOpen ? open
    : cachedOpen.key === openKey || !open.light ? (open.light ? cachedOpen.v : open)
    : { ...cachedOpen.v, status: open.status, processing: open.processing, searching: open.searching, english: open.english,
      transcript: open.transcript, language: open.language, error: open.error, trip: open.trip };

  const row = (v: VoiceRequest) => (
    <li key={v.id}>
      <button type="button" className={`vi-row${v.id === open?.id ? " on" : ""}`} aria-current={v.id === open?.id ? "true" : undefined} onClick={() => setOpenId(v.id)}>
        <span className="vi-row-top">
          <b>{v.status === "new" && <span className="vi-dot" aria-label="New" />}{v.name}</b>
          <span className="vi-row-when">{v.id === newestId ? timeOf(v.createdAt) : dayOf(v.createdAt)}</span>
        </span>
        <span className="vi-row-trip">{v.processing ? "Reading the message…" : tripLine(v.trip) || (v.error ? "Couldn't read · try again" : "No trip details")}</span>
        {(v.chosenAt || v.choice) && <span className="vi-chosen">✅ Customer chose a flight</span>}
      </button>
    </li>
  );

  return (
    <section className="voice-inbox" aria-labelledby="vi-h">
      <h2 id="vi-h" className="sr-only">Voice requests</h2>
      {error && <p className="err-text" role="alert">{error}</p>}
      {items && items.length === 0 && <p className="note">No voice messages yet. They'll appear here as soon as a customer sends one.</p>}
      {!items && !error && <p className="hint"><span className="spin" aria-hidden="true" /> Loading voice requests…</p>}

      {items && items.length > 0 && open && shownOpen && (
        <div className="vi-layout">
          <aside className="vi-side" aria-label="Requests">
            <div className="vi-side-head">
              <span className="lbl">Newest</span>
              <button className="btn small-btn" onClick={() => void load()} disabled={loading}>{loading ? "Loading…" : "↻ Refresh"}</button>
            </div>
            <ul className="vi-rows">{row(items[0])}</ul>
            {earlier.length > 0 && (
              <>
                <button type="button" className="vi-earlier" aria-expanded={showEarlier} onClick={() => setShowEarlier((x) => !x)}>
                  {showEarlier ? "▾" : "▸"} Earlier requests ({earlier.length})
                </button>
                {showEarlier && <ul className="vi-rows">{earlier.map(row)}</ul>}
              </>
            )}
          </aside>

          <Detail key={open.id} v={shownOpen} saving={saving === open.id} onStatus={(s) => void setStatus(open.id, s)} onRetry={() => void retry(open.id)}
            onOpenPlanner={onOpenPlanner} onChange={update} />
        </div>
      )}
    </section>
  );
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const dayOf = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const shortDate = (d: string) => (d ? `${+d.slice(8, 10)} ${MON[+d.slice(5, 7) - 1]}` : "");
/** "COK → RUH · 15 Nov · 3 adults" for the list. */
function tripLine(t: VoiceTrip | null): string {
  if (!t) return "";
  const place = (p: VoiceTrip["from"]) => p?.airport || p?.city || "?";
  const route = t.from || t.to ? `${place(t.from)} → ${place(t.to)}` : "";
  const dates = t.depart ? (t.return ? `${shortDate(t.depart)}–${shortDate(t.return)}` : shortDate(t.depart)) : "";
  const n = t.adults + t.children + t.infants;
  return [route, dates, n ? `${n} ${n === 1 ? "adult" : t.children + t.infants ? "travellers" : "adults"}` : ""].filter(Boolean).join(" · ");
}

/** The open request: who, Call / Email / Status, the message with a play button, trip details and flights. */
function Detail({ v, saving, onStatus, onRetry, onOpenPlanner, onChange }: {
  v: VoiceRequest; saving: boolean; onStatus: (s: VoiceStatus) => void; onRetry: () => void;
  onOpenPlanner: (trip: VoiceTrip, from: string) => void; onChange: (r: VoiceRequest) => void;
}) {
  const play = v.audioUrl ? <PlayButton src={v.audioUrl} name={v.name} /> : null;
  return (
    <article className={`vi-item vi-detail${v.status === "new" ? " is-new" : ""}`} aria-label={`Voice message from ${v.name}`}>
      <header className="vi-top">
        <div>
          <strong className="vi-name">{v.name}</strong>
          <span className="hint"> {when(v.createdAt)} · {v.language ? `${v.language} · ` : ""}{clock(v.seconds)}</span>
        </div>
        <div className="vi-actions">
          {v.phone && <a className="btn solid" href={tel(v.phone)}>📞 Call {v.phone}</a>}
          {v.email && <a className="btn" href={`mailto:${v.email}?subject=${encodeURIComponent("Your trip with Sigma Travels")}`}>✉ Email</a>}
          <label className="vi-status">
            <span className="sr-only">Status</span>
            <select value={v.status} disabled={saving} onChange={(e) => onStatus(e.target.value as VoiceStatus)}>
              {VOICE_STATUSES.map((s) => <option key={s} value={s}>Status: {STATUS_LABEL[s]}</option>)}
            </select>
          </label>
        </div>
      </header>

      {v.processing ? (
        <div className="vi-text"><section className="vi-trans vi-msg">{play}
          <p className="vi-processing" role="status"><span className="spin" aria-hidden="true" /> Turning the voice into text… You can listen to it already.</p></section></div>
      ) : v.english ? (
        // The customer's own words first (blue label), then the English translation highlighted in yellow.
        v.transcript && v.transcript !== v.english ? (
          <div className="vi-text">
            <section className="vi-orig" aria-label="Original message">
              <p className="vi-label orig">Original · {v.language || "as spoken"}</p>
              <p lang="und">{v.transcript}</p>
            </section>
            <section className="vi-trans vi-msg" aria-label="English translation">{play}
              <div><p className="vi-label">English translation</p><p>“{v.english}”</p></div>
            </section>
          </div>
        ) : (
          <div className="vi-text">
            <section className="vi-trans vi-msg" aria-label="Message">{play}
              <div><p className="vi-label">Message · {v.language || "English"}</p><p>“{v.english}”</p></div>
            </section>
          </div>
        )
      ) : (
        <div className="vi-failed">
          {play}
          <p className="warn-text small">{v.error ?? "No text yet."}{v.audioUrl ? " You can still listen to the recording." : ""}</p>
          <button className="btn small-btn" onClick={onRetry} disabled={saving}>{saving ? "Trying again…" : "Try again"}</button>
        </div>
      )}
      {!v.audioUrl && !v.light && <p className="hint small">The recording can't be played right now.</p>}

      {v.light && !v.processing && <p className="vf-finding" role="status"><span className="spin" aria-hidden="true" /> Loading flights and the recording…</p>}
      {!v.processing && !v.light && v.choice && <ChoiceCard c={v.choice} />}
      {!v.processing && !v.light && <VoiceTripBox v={v} onOpenPlanner={(trip) => onOpenPlanner(trip, v.name)} onChange={onChange} />}
      {!v.processing && !v.light && v.english && <VoiceFlights key={`${v.id}:${JSON.stringify(v.trip)}`} v={v} onChange={onChange} />}
    </article>
  );
}

/** Round ▶ / ❚❚ button that plays the customer's recording, with a thin progress ring. */
function PlayButton({ src, name }: { src: string; name: string }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [pct, setPct] = useState(0);
  const toggle = () => {
    const a = ref.current;
    if (!a) return;
    if (a.paused) void a.play().catch(() => setPlaying(false)); else a.pause();
  };
  return (
    <>
      <button type="button" className="vi-play" aria-label={`${playing ? "Pause" : "Play"} the recording from ${name}`} onClick={toggle}
        style={{ ["--p" as string]: `${pct}%` }}>{playing ? "❚❚" : "▶"}</button>
      <audio ref={ref} src={src} preload="none" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setPct(0); }}
        onTimeUpdate={(e) => { const a = e.currentTarget; setPct(a.duration ? (a.currentTime / a.duration) * 100 : 0); }} />
    </>
  );
}
