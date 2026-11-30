import { useSyncExternalStore } from "react";
import { Mic, MicOff, PhoneCall, PhoneOff, Volume2 } from "lucide-react";
import { MascotAvatar } from "@/components/allma/mascot";
import { Avatar } from "@/components/allma/safety-network/add-safety-contact";
import { getSosEscalation, type EscalationState } from "@/lib/sos-escalation-controller";
import { runSosInlineCallAction, useSosInlineCall } from "@/lib/sos-inline-call";
import type { ActiveSos } from "@/lib/sos-active";
import { cn } from "@/lib/utils";

const RINGING = ["queued", "initiating", "calling", "ringing"];
const fmt = (s: number) =>
  `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

/** The "agent is on it" line shown while an SOS is live: three bouncing dots
 * plus the label, so everyone in the room can see Allma is actively working —
 * the same kind of working indicator the user sees from their assistant. */
function WorkingLine() {
  return (
    <p className="mt-0.5 flex items-center gap-1.5 text-[11px] font-semibold text-chat-accent">
      <span className="flex items-center gap-[3px]" aria-hidden>
        <span className="h-1 w-1 animate-bounce rounded-full bg-current" style={{ animationDelay: "0ms" }} />
        <span className="h-1 w-1 animate-bounce rounded-full bg-current" style={{ animationDelay: "150ms" }} />
        <span className="h-1 w-1 animate-bounce rounded-full bg-current" style={{ animationDelay: "300ms" }} />
      </span>
      Allma is working
    </p>
  );
}

/** Replaces the logo/title area of the header while an SOS is active. Every status comes from real call rows. */
export function SosHeaderStatus({ sos }: { sos: ActiveSos }) {
  if (sos.ended) return <SosEndedStatus sos={sos} />;
  return <SosLiveHeaderStatus sos={sos} />;
}

function SosEndedStatus({ sos }: { sos: ActiveSos }) {
  const at = sos.endedAt
    ? new Date(sos.endedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;
  return (
    <div className="pointer-events-none flex min-w-0 items-center justify-center gap-2.5" role="status" aria-live="polite">
      <span className="relative shrink-0 rounded-full">
        <MascotAvatar className="h-10 w-10" />
      </span>
      <div className="min-w-0 leading-tight">
        <p className="truncate text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
          Shared emergency conversation
        </p>
        <p className="flex items-center gap-1.5 truncate text-[13px] font-bold text-foreground">
          <PhoneOff className="h-3.5 w-3.5 shrink-0" />
          SOS ended
        </p>
        <p className="truncate text-[11px] text-muted-foreground">
          {at ? `Stopped at ${at} · ` : ""}Calling and location sharing stopped
        </p>
      </div>
    </div>
  );
}

function SosLiveHeaderStatus({ sos }: { sos: ActiveSos }) {
  const ctrl = getSosEscalation(sos.activityId, sos.type);
  const state: EscalationState = useSyncExternalStore(
    (l) => ctrl.subscribe(l),
    () => ctrl.state,
    () => ctrl.state,
  );
  const inline = useSosInlineCall();
  const call = inline?.activityId === sos.activityId ? inline : null;
  const locationSuffix = sos.locationShared ? " · Location shared" : "";

  if (call?.status === "connected") {
    return (
      <div className="flex min-w-0 items-center justify-center gap-2" role="status" aria-live="polite">
        <span className="relative shrink-0 rounded-full p-[2px] ring-2 ring-success sos-header-ring-ok">
          <Avatar name={call.name} url={call.avatarUrl ?? null} size={36} />
        </span>
        <div className="min-w-0 leading-tight">
          <p className="truncate text-[10px] font-bold uppercase tracking-[0.14em] text-destructive">
            Shared emergency conversation
          </p>
          <p className="truncate text-[14px] font-bold">{call.name}</p>
          <p className="flex items-center gap-1 text-[11px] font-semibold text-success">
            <span className="h-1.5 w-1.5 rounded-full bg-success" /> Connected · {fmt(call.seconds)}
            {locationSuffix}
          </p>
          <WorkingLine />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={call.muted ? "Unmute" : "Mute"}
            onClick={() => runSosInlineCallAction("toggleMute")}
            className={cn(
              "grid h-8 w-8 place-items-center rounded-full border border-border bg-card",
              call.muted && "bg-foreground text-background",
            )}
          >
            {call.muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
          </button>
          <button
            type="button"
            aria-label="Speaker"
            onClick={() => runSosInlineCallAction("toggleSpeaker")}
            className={cn(
              "hidden h-8 w-8 place-items-center rounded-full border border-border bg-card min-[380px]:grid",
              call.speaker && "bg-primary text-primary-foreground",
            )}
          >
            <Volume2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label="End call"
            onClick={() => void runSosInlineCallAction("hangUp")}
            className="grid h-8 w-8 place-items-center rounded-full bg-destructive text-destructive-foreground"
          >
            <PhoneOff className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  }

  const callable = state.targets.filter((t) => !t.ineligible_reason);
  const ringing = state.attempts.filter((a) => RINGING.includes(a.status));
  const tried = new Set(state.attempts.map((a) => a.recipient_id)).size;
  const total = callable.length;
  let callLine: string;
  if (call?.status === "connecting") callLine = `${call.name} is picking up…`;
  // The escalation controller only runs on the person in need's device; for a
  // responder who joined the room it never loads, so a "Loading…" line would
  // sit there forever. "Alerting…" is true for everyone watching the SOS.
  else if (state.gsmEscalated && state.telecom.status === "triggering")
    callLine = "Dialing emergency contacts via GSM phone call and SMS…";
  else if (
    state.gsmEscalated &&
    (state.telecom.status === "completed" || state.telecom.status === "partial")
  )
    callLine = `Alerted ${state.telecom.contactsAlerted} contacts via mobile call & SMS`;
  else if (state.loading) callLine = "Alerting the Safety Network…";
  else if (state.noTargets) callLine = "No callable contacts — trying GSM fallback";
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
    callLine = `Ringing ${list.slice(0, 3).join(", ")}${list.length > 3 ? ` +${list.length - 3} more` : ""}`;
  } else if (state.waitSeconds) callLine = `Next round in ${state.waitSeconds}s`;
  else if (tried > 0) callLine = "Waiting for someone to answer";
  else callLine = "Alerting your Safety Network…";

  return (
    <div className="pointer-events-none flex min-w-0 items-center justify-center gap-2.5" role="status" aria-live="polite">
      <span className="sos-header-ring relative shrink-0 rounded-full">
        <MascotAvatar className="h-10 w-10" />
      </span>
      <div className="min-w-0 leading-tight">
        <p className="truncate text-[10px] font-bold uppercase tracking-[0.14em] text-destructive">
          Shared emergency conversation
        </p>
        <p className="flex items-center gap-1.5 truncate text-[13px] font-bold text-destructive">
          <PhoneCall className="h-3.5 w-3.5 shrink-0 animate-pulse" />
          Calling Safety Network
          {total ? (
            <span className="font-semibold text-muted-foreground">
              · {Math.min(tried, total)}/{total}
            </span>
          ) : null}
        </p>
        <p className="truncate text-[11px] text-muted-foreground">
          {callLine}
          {locationSuffix}
        </p>
        <WorkingLine />
      </div>
    </div>
  );
}
