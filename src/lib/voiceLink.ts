/**
 * Links in Sunny's emails ("Open the Agent Desk", "Open in the Agent tab") carry the request they are about:
 * https://<site>/?voice=<request id>. At startup the id moves from the address into sessionStorage, so it
 * survives a Google sign-in on the way (same tab), and the address stays clean for Refresh and later visits.
 * The Agent tab then opens that request instead of the newest one.
 */
const KEY = "sigma-voice-link";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Call once before the app renders. */
export function captureVoiceLink(): void {
  try {
    const url = new URL(window.location.href);
    const id = url.searchParams.get("voice");
    if (id === null) return;
    url.searchParams.delete("voice");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    if (UUID.test(id)) sessionStorage.setItem(KEY, id.toLowerCase());
  } catch { /* storage blocked: the newest request opens, as before */ }
}

/** The request an email link asked for, if any (left in place). */
export function peekVoiceLink(): string | null {
  try { return sessionStorage.getItem(KEY); } catch { return null; }
}

/** The request an email link asked for, if any (used up, so it opens only once). */
export function takeVoiceLink(): string | null {
  const id = peekVoiceLink();
  try { sessionStorage.removeItem(KEY); } catch { /* ignore */ }
  return id;
}
