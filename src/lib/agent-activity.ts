/**
 * Live "what Allma is doing" line for the app header. The chat writes its
 * current activity here (searching, booking, writing…) and the header in
 * app-shell reads it — the same external-store pattern as sos-active, so
 * the header updates in real time while a reply is being produced.
 */
type Listener = () => void;

let activity: string | null = null;
const listeners = new Set<Listener>();

export function setAgentActivity(next: string | null) {
  if (activity === next) return;
  activity = next;
  listeners.forEach((listener) => listener());
}

export function subscribeAgentActivity(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAgentActivity() {
  return activity;
}
