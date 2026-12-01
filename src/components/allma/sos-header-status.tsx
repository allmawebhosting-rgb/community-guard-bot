import { useSyncExternalStore } from "react";
import { getSosEscalation, type EscalationState } from "@/lib/sos-escalation-controller";
import { useSosInlineCall } from "@/lib/sos-inline-call";
import type { ActiveSos } from "@/lib/sos-active";

const RINGING = ["queued", "initiating", "calling", "ringing"];
const fmt = (s: number) =>
  `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

const EMPTY_STATE: EscalationState = {
  loading: false,
  running: false,
  round: 0,
  waitSeconds: null,
  targets: [],
  attempts: [],
  answered: null,
  noTargets: false,
  error: null,
  welfareConfirmed: false,
  gsmEscalated: false,
  telecom: { status: "idle", contactsAlerted: 0, message: null },
};
const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_STATE;

export type SosStatusLine = {
  /** The whole SOS state as one line for the shared chat header's status row. */
  line: string;
  /** True while the SOS is live (not ended). */
  live: boolean;
  /** True while a responder call is connected. */
  connected: boolean;
};

/**
 * The SOS status as ONE line for the shared chat header (Allma, 2026-12-01:
 * the SOS must use the same header as the normal chat, with "Calling Safety
 * Network" and every other SOS activity shown in that header's status line —
 * the same place agent work like a booking shows its process). Every value
 * comes from the real escalation controller / inline call state; nothing is
 * invented. Call controls (mute / speaker / end call) live in the SOS room
 * itself, so the header only carries status, exactly like the normal chat.
 */
export function useSosStatusLine(sos: ActiveSos | null): SosStatusLine | null {
  const ctrl = sos && !sos.ended ? getSosEscalation(sos.activityId, sos.type) : null;
  const state: EscalationState = useSyncExternalStore(
    ctrl ? (l) => ctrl.subscribe(l) : noopSubscribe,
    ctrl ? () => ctrl.state : emptySnapshot,
    ctrl ? () => ctrl.state : emptySnapshot,
  );
  const inline = useSosInlineCall();
  if (!sos) return null;
  const locationSuffix = sos.locationShared ? " · Location shared" : "";

  if (sos.ended) {
    const at = sos.endedAt
      ? new Date(sos.endedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : null;
    return {
      line: `SOS ended${at ? ` at ${at}` : ""} — calling stopped`,
      live: false,
      connected: false,
    };
  }

  const call = inline?.activityId === sos.activityId ? inline : null;
  if (call?.status === "connected") {
    const first = call.name.trim().split(/\s+/)[0] || call.name;
    return {
      line: `Connected to ${first} · ${fmt(call.seconds)}${locationSuffix}`,
      live: true,
      connected: true,
    };
  }
  if (call?.status === "connecting") {
    const first = call.name.trim().split(/\s+/)[0] || call.name;
    return { line: `${first} is picking up…${locationSuffix}`, live: true, connected: false };
  }

  const callable = state.targets.filter((t) => !t.ineligible_reason);
  const ringing = state.attempts.filter((a) => RINGING.includes(a.status));
  const tried = new Set(state.attempts.map((a) => a.recipient_id)).size;
  const total = callable.length;
  const base = `Calling Safety Network${total ? ` · ${Math.min(tried, total)}/${total}` : ""}`;

  if (state.gsmEscalated && (state.telecom.status === "completed" || state.telecom.status === "partial")) {
    return {
      line: `Alerted ${state.telecom.contactsAlerted} contacts via mobile call & SMS${locationSuffix}`,
      live: true,
      connected: false,
    };
  }
  if (state.noTargets) {
    return {
      line: `No callable contacts — trying GSM fallback${locationSuffix}`,
      live: true,
      connected: false,
    };
  }

  let detail: string | null = null;
  if (state.gsmEscalated && state.telecom.status === "triggering")
    detail = "Dialing contacts via GSM call & SMS…";
  else if (ringing.length) {
    // One entry per person (attempts repeat across rounds), tidy casing and a
    // short list — a raw name dump with duplicates looks broken in the header.
    const names = new Map<string, string>();
    for (const attempt of ringing) {
      const first = attempt.full_name.trim().split(/\s+/)[0];
      if (!first) continue;
      const key = attempt.recipient_id ?? first.toLowerCase();
      if (names.has(key)) continue;
      names.set(key, first.charAt(0).toUpperCase() + first.slice(1));
    }
    const list = [...names.values()];
    detail = `Ringing ${list.slice(0, 3).join(", ")}${list.length > 3 ? ` +${list.length - 3} more` : ""}`;
  } else if (state.waitSeconds) detail = `Next round in ${state.waitSeconds}s`;
  else if (tried > 0) detail = "Waiting for someone to answer";
  // While state.loading, detail stays null — the base line alone reads right.

  return {
    line: `${base}${detail ? ` · ${detail}` : ""}${locationSuffix}`,
    live: true,
    connected: false,
  };
}
