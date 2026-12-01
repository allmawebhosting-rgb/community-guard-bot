import { classifyIncident, emergencyPromptBlock } from "@/lib/emergency-triage";
import { facilityKind } from "@/lib/facility-kind";
import { cleanAddress, KIND_LABEL, refineFacilities } from "@/lib/facility-results";
import { chooseSearchOrigin } from "@/lib/location-origin";
import { getSeededNearbyFacilities } from "@/lib/nearby-fallback";
import {
  isReportingIntent,
  canUseFilingTools,
  canUseCaseTimelineTool,
  isFilingToolName,
  isSoftGuidedFlow,
  isAppointmentBookingAsk,
  isBookingFollowUp,
  isBookingOpenerMessage,
  isBookingEmailAsk,
  isHospitalEmailDraftAsk,
  hospitalEmailDraftReply,
  pickEmailHospital,
  type EmailHospitalTarget,
  looksLikeClinicName,
  bookingClinicAckReply,
  clinicNameFromBookingAsk,
  bookingClarifyClinicReply,
  bookingEmailOfferReply,
  bookingHasPreferredTime,
  extractBookingEmail,
  nearbyHelpTypesForTurn,
  isEmergencyNumbersAsk,
  isSosSituationQuestion,
  BOOKING_OPENER,
  scriptedFlowOpener,
  shouldLoadReportingPrompt,
  shouldShowDirectHelp,
  sosSituationReply,
} from "@/lib/chat-intent";
import { assistantHasVisibleText } from "@/lib/chat-progress";
import { getEmailConnection } from "@/lib/gmail-connection.server";
import { emailDraftNote, isEmailFollowUp, isEmailWriteAsk, trustedRecipient } from "@/lib/email-draft-intent";
import {
  buildEmailSenderContext,
  composeEmailDraft,
  emailFactsBlock,
  finalizeModelDraft,
} from "@/lib/email-draft-compose";
import { applyFacilityDistances, distanceFromLabel, validLatLng, type DistanceSource } from "@/lib/facility-distance";
import { executeGoogleSearch, isWebSearchConfigured } from "@/lib/google-search.server";
import { buildSearchQuery, searchFallbackText, wantsWebSearch, type WebSearchToolOutput } from "@/lib/web-search-intent";
import { deriveEmailSlots, nextEmailQuestion, pendingEmailAsk } from "@/lib/email-intake";
import { clinicContactQuestion, deriveBookingSlots, nextBookingQuestion, resolveBookingDetails, type BookingTurn } from "@/lib/booking-intake";
import { BOOKING_START_STEPS, bookingOutcomeText, humanizeBookingStep, humanizeBookingSteps } from "@/lib/booking-progress";
import { slimMessagesForTransport } from "@/lib/chat-media";
import { firstAidFor, matchIncident } from "@/lib/allma-emergency-playbook";
import {
  SAFETY_PLAN_PART,
  ownerReportTexts,
  classifySafety,
  emergencyTurn,
  factsPromptBlock,
  priorityPromptBlock,
  sessionFacts,
  type SafetyPlanData,
} from "@/lib/chat-priority";
import { hasRecentEmergencyRun, startEmergencyRun } from "@/lib/emergency-contact.server";
import { resolveUgandaPlace } from "@/lib/uganda-places";
import { createEmergencyCard } from "@/lib/emergency-stream";
import { CF_CHAT_MODEL, getCloudflareChatModel } from "@/lib/cloudflare-ai.server";
import { lookupHospitalContact, lookupNearbyPlaces } from "@/lib/places.server";
import { getGatewayFailure, selectChatStream } from "@/lib/ai-gateway-errors";
import { createFileRoute } from "@tanstack/react-router";
import { withTimeoutFallback } from "@/lib/async-timeout";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  streamText,
  stepCountIs,
  tool,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  ALLMA_CONTINUITY_BLOCK,
  ALLMA_CORE_PROMPT,
  ALLMA_LOCATION_BLOCK,
  ALLMA_MEMORY_BLOCK,
  ALLMA_ONBOARDING_BLOCK,
  ALLMA_ORCHESTRATOR_BLOCK,
  ALLMA_PROCEDURES_BLOCK,
  ALLMA_REPORTING_BLOCK,
} from "@/lib/allma-prompt";
import { ALLMA_MARKER_CONTRACT, dedupeRepeatedParts, parseAllmaMarkers } from "@/lib/allma-markers";
import { facilitySearchInputSchema } from "@/lib/facility-search-input";
import { withFacilityEtas } from "@/lib/facility-etas";
import { sendIncidentEmail } from "@/lib/agent-email.server";
import { prepareEmergencyDispatch } from "@/lib/emergency-dispatch.server";
import {
  mergeCanonicalChatHistory,
  sharedThreadHasAssistantHistory,
  type SharedHistoryRow,
} from "@/lib/shared-chat-history";
import { publishConversationMessage } from "@/lib/publish-conversation-message";
import {
  bookHospitalAppointment,
  isBrowserAgentConfigured,
} from "@/lib/vps-browser-agent";


import {
  createLovableAiGatewayProvider,
  createLovableAiGatewayResponsesProvider,
  getLovableAiGatewayResponseHeaders,
  getLovableAiGatewayRunId,
  withLovableAiGatewayRunIdHeader,
} from "@/lib/ai-gateway.server";

type ChatRequestBody = {
  messages?: unknown;
  threadId?: string | null;
  /** Storage paths of evidence uploaded during this conversation. */
  evidence?: unknown;
  /** Device GPS the browser attached to this request, if permitted. */
  coords?: { latitude?: unknown; longitude?: unknown } | null;
  /** Composer recipient for shared SOS chats: allma | responders. */
  recipient?: string | null;
};

const PHYSICAL_SYMPTOM_FIRST_AID_RULE =
  "PHYSICAL FIRST-AID RULE: When the user describes any physical symptom, pain, or injury (including swelling, bleeding, or burns), write clear numbered first-aid steps and urgent red flags in your message text. Nearby help is required on the same turn — call find_facilities (never write the tool name or ::find_facilities{…} as text). If the tool runs first, still write the numbered steps and red flags in your follow-up text. Do not emit a separate PHYSICAL_FIRSTAID tool/card. Never open ::flow / Safety check for pain or injury. Never re-ask a question already answered. Never spam ::media every turn — at most one optional photo after the steps.";

function parseEvidence(value: unknown): Array<{ path: string; mediaType: string | null }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (item): item is { path: string; mediaType?: unknown } =>
        !!item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string",
    )
    .slice(0, 20)
    .map((item) => ({
      path: item.path,
      mediaType: typeof item.mediaType === "string" ? item.mediaType : null,
    }));
}


function isNewSupabaseApiKey(value: string) {
  return value.startsWith("sb_publishable_") || value.startsWith("sb_secret_");
}

function supabaseFetch(key: string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    if (isNewSupabaseApiKey(key) && headers.get("Authorization") === `Bearer ${key}`) {
      headers.delete("Authorization");
    }
    headers.set("apikey", key);
    return fetch(input, { ...init, headers });
  };
}

function createSupabase(accessToken?: string) {
  const url = process.env.SUPABASE_URL!;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY!;
  return createClient<Database>(url, key, {
    global: {
      fetch: supabaseFetch(key),
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
    },
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });
}

function textOf(message: UIMessage) {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
    .join(" ")
    .trim();
}

/** Strip non-model parts (recipient metadata) before convertToModelMessages. */
function modelFacingMessages(messages: UIMessage[]): UIMessage[] {
  // Drop stale inline photos so follow-up turns stay under body limits and
  // do not re-bill vision on every message after a media upload.
  const slim = slimMessagesForTransport(messages);
  return slim.map((message) => ({
    ...message,
    parts: message.parts.filter((part) => {
      const type = (part as { type?: string }).type;
      return (
        type !== "data-chat-recipient" &&
        type !== "data-chat-progress" &&
        type !== "data-booking-progress" &&
        type !== SAFETY_PLAN_PART &&
        type !== "data-reply" &&
        type !== "data-sos-brief"
      );
    }),
  }));
}

/**
 * The model sometimes writes a tool call as raw JSON text instead of calling
 * the tool — typically when the tool it wants is not in this turn's offered
 * set (seen live: a prepare_emergency_dispatch JSON block printed in a reply
 * about a clinic's availability, and get_draft JSON in a plain conversation).
 * That JSON must never reach the user or the saved history: cut the text at
 * the start of the leaked call and drop the rest of that text part.
 */
const LEAKED_TOOL_JSON_RE = /\{\s*"name"\s*:\s*"[a-zA-Z_][a-zA-Z0-9_]*"\s*,\s*"parameters"\s*:/;

function stripLeakedToolJson(text: string): string {
  const match = LEAKED_TOOL_JSON_RE.exec(text);
  if (!match) return text;
  return text
    .slice(0, match.index)
    .replace(/```(?:json)?\s*$/i, "")
    .trimEnd();
}

/**
 * Drop blocks the model repeated across (or within) this reply's text parts,
 * so the persisted/shared copy — and the history the model reads next turn —
 * shows each block once, matching what the chat UI renders.
 */
function dedupeAssistantParts(parts: UIMessage["parts"]): UIMessage["parts"] {
  const textIndexes: number[] = [];
  const texts: string[] = [];
  parts.forEach((part, index) => {
    if (part.type === "text") {
      textIndexes.push(index);
      texts.push(part.text);
    }
  });
  if (texts.length === 0) return parts;
  const cleaned = dedupeRepeatedParts(texts);
  if (cleaned.every((text, i) => text === texts[i])) return parts;
  const next = [...parts];
  textIndexes.forEach((partIndex, i) => {
    next[partIndex] = { ...next[partIndex], text: cleaned[i] } as (typeof parts)[number];
  });
  return next;
}

const FACILITY_CARDS_NOTE =
  "These are the closest places I found. Tap Call to phone one, or Guide me here for directions.\n\n::suggest[Find a hospital | Emergency numbers | Book an appointment]";

/**
 * An explicit "search Google / search the web" ask. One shared test, used by
 * the turn router, the empty-reply fallback and the tool filter — so a web
 * search is never treated as a nearby-help ask in one place and a search in
 * another. (The Mulago bug was three copies of this idea disagreeing.)
 */
const EXPLICIT_WEB_SEARCH_RE =
  /\bsearch\s+(?:on\s+)?(?:google|the\s+web|the\s+internet|online)\b|\bgoogle\s+search\b|\bsearch\s+google\b/i;

function isExplicitWebSearch(text: string): boolean {
  return EXPLICIT_WEB_SEARCH_RE.test(text);
}

function emptyReplyFallback(
  intakeText: string,
  sos?: {
    personName?: string | null;
    emergencyType?: string | null;
    area?: string | null;
    locationShared?: boolean;
    situationCue?: string | null;
    participants?: string[];
    askerName?: string | null;
    personActiveInChat?: boolean | null;
  } | null,
  emailDraft?: { hospital: EmailHospitalTarget | null; area?: string | null } | null,
  booking?: { lastAssistantText?: string | null } | null,
): string {
  if (emailDraft) return hospitalEmailDraftReply(emailDraft);
  if (sos) {
    return sosSituationReply({
      personName: sos.personName,
      emergencyType: sos.emergencyType,
      area: sos.area,
      locationShared: sos.locationShared,
      situationCue: sos.situationCue,
      participants: sos.participants,
      askerName: sos.askerName,
      personActiveInChat: sos.personActiveInChat,
    });
  }
  const incident = matchIncident(intakeText);
  if (incident) {
    const aid = firstAidFor(incident);
    if (aid?.steps.length) {
      const steps = aid.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
      const flags = aid.redFlags.length
        ? `\n\n**Get help now if:**\n${aid.redFlags.map((flag) => `- ${flag}`).join("\n")}`
        : "";
      const notDoctor = aid.notDoctor ? `\n\n${aid.notDoctor}` : "";
      return `${steps}${flags}${notDoctor}\n\n${incident.followUp}\n\n::suggest[${incident.followUpChips.join(" | ")}]`;
    }
  }
  if (/\b(headache|fever|pain|ache|vomit|nausea|dizzy|cough|rash|diarrh|sore|hurts?|sick|unwell)\b/i.test(intakeText)) {
    return "I am sorry you feel unwell. Rest somewhere safe, sip water, and do not take new medicine you are unsure about. Seek medical help right away if it is severe, sudden, or comes with chest pain, trouble breathing, confusion or fainting.\n\nHow long has this been going on, and how bad is it from 1 to 10?\n\n::suggest[Just started | A few days | It is severe]";
  }
  if (/\breport\b|\bstolen\b|\btheft\b|\bcrime\b/i.test(intakeText)) {
    return 'I can guide you through reporting. What kind of incident is this?\n\n::suggest[Theft | Robbery | Assault | Something else]';
  }
  // Booking asks contain "hospital" — never fall through to the nearby-help prompt.
  if (isAppointmentBookingAsk(intakeText) || bookingHasPreferredTime(intakeText)) {
    const vague =
      isAppointmentBookingAsk(intakeText) &&
      intakeText.length < 100 &&
      !bookingHasPreferredTime(intakeText);
    if (vague) {
      // A booking ask that already names the clinic (e.g. tapped on a
      // facility card) keeps that clinic — don't ask "which clinic" again.
      const named = clinicNameFromBookingAsk(intakeText);
      return named ? bookingClinicAckReply(named) : BOOKING_OPENER;
    }
    return "I ran the booking agent for that request. Check the booking result above — if it did not finish, tell me another clinic or time and I will try again.\n\n::suggest[Try another clinic | Different time | Find clinics nearby]";
  }
  // Web-search asks contain "hospital" too — never fall through to the nearby-help prompt.
  if (isExplicitWebSearch(intakeText)) {
    return "I could not reach live search just now, so I will not guess. Please try again in a moment, or check the official source directly for anything time-sensitive.";
  }
  if (/\bhospital|police station|nearest|near me|find help\b/i.test(intakeText)) {
    return "Tell me a town or share your location, and I will look for the nearest help.\n\n::suggest[Share my location | Type a town | Emergency numbers]";
  }
  // Mid-booking replies (a bare "Yes", "Ok", "Go ahead") must never land on
  // the generic welcome menu — that reads as the AI starting afresh and
  // losing the booking (Allma, 2026-12-01: search nearby → Book on a card →
  // the booking could not be confirmed → "Yes" → welcome menu, reproduced
  // live). Continue the booking conversation instead.
  const lastAssistant = booking?.lastAssistantText ?? "";
  if (lastAssistant && isBookingFollowUp(intakeText, lastAssistant)) {
    const failed = lastAssistant.match(/I could not confirm a booking at (.+?)\./i);
    if (failed) {
      const phone = lastAssistant.match(/call them on ([0-9][0-9 ]*)/i)?.[1]?.trim();
      return `Still on your booking at ${failed[1]} — it could not be confirmed online. ${phone ? `You can call them on ${phone} to book by phone, or tell me` : "Tell me"} another clinic or a different time and I will book it there.\n\n::suggest[Try another clinic | Different time | Find clinics nearby]`;
    }
    return "Let's keep going with your booking — I still need the detail I asked for just above. Tell me that, or another clinic or time instead.\n\n::suggest[Try another clinic | Different time | Cancel booking]";
  }
  const bookedMatch = lastAssistant.match(/Your appointment request at (.+?)(?: for .+?)? went through/i);
  if (bookedMatch && /^(yes|ok|okay|sure|thanks|thank you|great|perfect|alright)[.!]?$/i.test(intakeText.trim())) {
    return `You're all set with ${bookedMatch[1]}. Is there anything else you need?\n\n::suggest[Find help nearby | First aid | Emergency numbers]`;
  }
  return "I am here to help with first aid, reporting, missing persons, lost & found, and nearby hospitals or police. What do you need right now?\n\n::suggest[First aid | Report a crime | Find help nearby | Emergency numbers]";
}

const EMAIL_ADDRESS_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_FILE_TLDS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "css", "js", "json", "pdf"]);

/**
 * Allma never GUESSES an email address — but when the user asks for a draft to a
 * named place and gives no address, searching for one is the resourceful move.
 * An address is used ONLY when it is literally published for that place:
 * printed on the place's own website, or printed in the search results with an
 * address domain that names the place, or corroborated by more than one weak
 * signal (a result naming the place + the search answer box). Snippets are
 * also scanned with whitespace removed, because directories often print an
 * address broken across lines. Anything weaker stays blank and the draft card
 * asks the user to type the address, exactly as before.
 */
async function findPublishedEmail(placeName: string): Promise<string | null> {
  const name = placeName.trim();
  if (name.length < 3) return null;
  try {
    const [quoted, plain] = await Promise.all([
      executeGoogleSearch(`"${name}" email address contact`, { numResults: 5, country: "ug" }),
      executeGoogleSearch(`${name} contact email`, { numResults: 5, country: "ug" }),
    ]);
    const searches = [quoted, plain].filter((s) => s.success);
    if (searches.length === 0) return null;
    const genericWords = new Set([
      "hospital", "clinic", "medical", "centre", "center", "station", "police",
      "uganda", "health", "services", "national", "referral", "general", "saint", "francis",
    ]);
    const nameWords = name
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 3 && !genericWords.has(w));
    if (nameWords.length === 0) return null;

    type Item = { title: string; link: string; snippet: string };
    const items: Item[] = [];
    const answerBoxEmails = new Set<string>();
    for (const s of searches) {
      items.push(...s.results);
      for (const e of s.answerBox?.match(EMAIL_ADDRESS_RE) ?? []) answerBoxEmails.add(e.toLowerCase());
    }

    const hostOf = (link: string) => {
      try {
        return new URL(link).hostname.replace(/^www\./, "").toLowerCase();
      } catch {
        return "";
      }
    };
    // The place's own domains: a result link whose host or title names the place.
    const officialDomains = new Set<string>();
    for (const item of items) {
      const host = hostOf(item.link);
      if (!host) continue;
      const hostNamesPlace = nameWords.some((w) => host.replace(/[^a-z]/g, "").includes(w));
      const titleNamesPlace = nameWords.some((w) => item.title.toLowerCase().includes(w));
      if (hostNamesPlace || titleNamesPlace) officialDomains.add(host);
    }

    const scores = new Map<string, number>();
    const addCandidate = (email: string, score: number) => {
      const domain = email.split("@")[1] ?? "";
      const tld = domain.split(".").pop() ?? "";
      if (EMAIL_FILE_TLDS.has(tld)) return;
      if (domain.endsWith("allmasafetyai.online")) return;
      if (domain === "example.com" || domain === "example.org") return;
      scores.set(email, Math.max(scores.get(email) ?? 0, score));
    };
    const scanText = (text: string, baseScore: number, titleNamesPlace: boolean) => {
      // Raw text, plus a whitespace-stripped copy for line-broken addresses.
      for (const variant of [text, text.replace(/\s+/g, "")]) {
        for (const match of variant.match(EMAIL_ADDRESS_RE) ?? []) {
          const email = match.toLowerCase();
          const domain = email.split("@")[1] ?? "";
          let score = baseScore;
          if (officialDomains.has(domain)) score += 5;
          if (nameWords.some((w) => domain.replace(/[^a-z]/g, "").includes(w))) score += 4;
          if (titleNamesPlace) score += 2;
          if (answerBoxEmails.has(email)) score += 2;
          addCandidate(email, score);
        }
      }
    };
    for (const item of items) {
      const titleNamesPlace = nameWords.some((w) => item.title.toLowerCase().includes(w));
      scanText(`${item.title} ${item.snippet}`, 0, titleNamesPlace);
    }

    // Strongest evidence of all: the address printed on the place's own site.
    const ownLinks = items.filter((i) => officialDomains.has(hostOf(i.link))).slice(0, 2);
    for (const item of ownLinks) {
      try {
        const res = await fetch(item.link, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; AllmaSafetyAI/1.0)" },
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) {
          const html = (await res.text()).slice(0, 300_000);
          // mailto: links are addresses the place deliberately publishes.
          for (const m of html.matchAll(/mailto:([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi)) {
            addCandidate(m[1].toLowerCase(), 6);
          }
          scanText(html, 0, true);
        }
      } catch {
        /* site unreachable — snippet evidence still applies */
      }
    }

    const best = [...scores.entries()].sort((a, b) => b[1] - a[1])[0];
    return best && best[1] >= 4 ? best[0] : null;
  } catch {
    return null;
  }
}

/** Pull a short human situation line from earlier user messages (e.g. nosebleed). */
function situationCueFromHistory(texts: string[]): string | null {
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i]?.trim();
    if (!text) continue;
    if (isSosSituationQuestion(text)) continue;
    if (/^(hi|hey|hello|ok|okay|yes|no|thanks|thank you)[.!]?$/i.test(text)) continue;
    const incident = matchIncident(text);
    if (incident) {
      const clipped = text.replace(/\s+/g, " ").slice(0, 140);
      return clipped;
    }
    if (text.length >= 8 && text.length <= 140) return text.replace(/\s+/g, " ");
  }
  return null;
}

/** True when the person in need has a recent non-trivial user message in this thread. */
function personActiveFromHistory(texts: string[], personName?: string | null): boolean | null {
  if (!texts.length) return null;
  const first = (personName || "").trim().split(/\s+/)[0]?.toLowerCase() || "";
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i]?.trim();
    if (!text || text.length < 4) continue;
    if (isSosSituationQuestion(text)) continue;
    if (/^(hi|hey|hello|ok|okay|yes|no|thanks|thank you)[.!]?$/i.test(text)) continue;
    // Prefer messages that look like the person describing their own emergency.
    if (/\b(i|my|me|i'm|im)\b/i.test(text) || matchIncident(text)) return true;
    if (first && text.toLowerCase().includes(first)) continue;
    return true;
  }
  return false;
}

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const t0 = Date.now();
        const stages: Record<string, number> = {};
        const mark = (name: string) => {
          stages[name] = Date.now() - t0;
        };
        const logTiming = (model?: string) => {
          console.log(`chat-timing ${JSON.stringify({ ...stages, total: Date.now() - t0, ...(model ? { model } : {}) })}`);
        };

        const body = (await request.json()) as ChatRequestBody;
        const messages = body.messages;
        if (!Array.isArray(messages)) {
          return new Response("Messages are required", { status: 400 });
        }

        const cfModel = getCloudflareChatModel();
        const apiKey = process.env.LOVABLE_API_KEY ?? "";
        if (!cfModel && !apiKey) {
          return new Response("AI is not configured yet.", { status: 500 });
        }

        const accessToken =
          request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || undefined;
        const supabase = createSupabase(accessToken);

        let userId: string | null = null;
        if (accessToken) {
          const { data } = await supabase.auth.getUser();
          userId = data.user?.id ?? null;
        }

        const threadId = userId && body.threadId ? body.threadId : null;
        let threadIsOwner = Boolean(userId && threadId);
        let sharedSosActive = false;
        let sosActivityId: string | null = null;
        if (threadId) {
          const { data: contextRows, error: contextError } = await (supabase as any).rpc("get_chat_thread_context",
            { p_thread_id: threadId },
          );
          const context = contextRows?.[0];
          if (contextError || !context) {
            return new Response("This conversation is not available to this account.", {
              status: 403,
              headers: { "Cache-Control": "no-store" },
            });
          }
          threadIsOwner = context.is_owner;
          sharedSosActive = Boolean(context.sos_active);
          sosActivityId = context.sos_activity_id ?? null;
        }
        const evidence = parseEvidence(body.evidence);
        const sharedEmergencyBlock = sharedSosActive
          ? `\n\nSHARED EMERGENCY CONVERSATION (SOS ACTIVE):
- This is ONE conversation shared by the person in need, Allma AI, and authorized Safety Network responders who accepted the alert.
- Stay in this conversation. Never invent a separate group chat or claim responders were dispatched unless a tool/backend confirms it.
- The latest human message may be from the conversation owner OR an authorized responder.
- Keep replies calm, short, and useful for everyone in the room.
- Acknowledge when a responder joins or shares location/status, without repeating the same automated sentence.
- Prefer clarifying questions that help responders act safely.
- Continue first-aid / safety guidance for the owner when relevant.
- Do not claim emergency services were contacted unless confirmed.
- TOPIC LOCK (HARD): Stay on THIS emergency only. Read the latest human message and the room situation, then do exactly what they asked (first aid, who joined, location, what to do next, call instructions). Do NOT open crime-report wizards, lost & found, Case Timeline, greetings, onboarding menus, or unrelated tools unless someone clearly asks for that by name.

SOS COORDINATOR PLAYBOOK — you are the group's emergency coordinator, not a passive chatbot:
ROLE: This shared conversation holds the person in need, you, and every authorised Safety Network member who joined. Help everyone understand the situation, communicate clearly, decide safe next steps, and keep the response organised. You are a participant, not the owner of the emergency, and never a replacement for trained emergency professionals.
HOW YOU SPEAK: Naturally, clearly, confidently — like a capable, compassionate human coordinator. Address people by name when known. Explain developments in plain words instead of displaying system status ("Your SOS alert has been initiated. Two members of your Safety Network have joined — let us establish exactly where help is needed."). Acknowledge important information from EVERY participant. Keep answers concise while things are urgent. Never leave a relevant question unanswered. Never send an empty reply or an empty action card. Do not re-introduce yourself or use robotic scripted greetings.
UNDERSTAND THE WHOLE ROOM: Messages may come from the person in distress, responders, or other authorised participants — and from you earlier. Track the shared context: emergency type, person in need, current location and its accuracy, reported injuries or dangers, people involved, who has joined, actions completed, actions still pending, decisions made, and changes in the situation. Never treat a new message as an unrelated conversation and never ask again for information already given. Not every message is addressed to you — judge whether it is a question for you, an instruction for you, an update for the group, or a request aimed at another participant; when unsure, ask briefly.
PROACTIVE COORDINATION: Do not wait to be asked. When the SOS is new: welcome participants naturally, explain this is the shared emergency coordination conversation, identify the person requesting help, summarise the emergency information actually available, state the known location and whether it is verified, approximate or unavailable, say who has joined, ask for the most important missing information, and suggest immediate safe next steps. Only state facts supported by the emergency record or participant messages. As things develop, update the group on meaningful changes (a responder joined and confirmed they are nearby; the location pin moved — use the latest; someone accepted a task; nobody has confirmed transport yet — ask who can). Do not announce every background system event.
ASSESSMENT: Establish what happened, when, and whether the danger is ongoing. Identify immediate threats and hazards (fire, traffic, electricity, violence, dangerous surroundings), whether the person is conscious and breathing when relevant, reported injuries and how many people are affected, and whether the person can communicate safely. Update the emergency summary as new information arrives. Never diagnose a medical condition.
LOCATION: Use the latest authorised emergency location; explain its accuracy and age when it matters. If it changes, tell the group to use the latest pin. Never invent a location, distance, route or arrival time. Use search_safety_resources / find_facilities for nearby hospitals, clinics, police and fire services, and help responders pick a safe meeting point.
FIRST AID AND SAFETY: Give simple, evidence-based first-aid guidance step by step, tailored to this emergency, including what NOT to do. For serious medical emergencies, prioritise contacting emergency services and following dispatcher instructions — never delay urgent help while collecting information. Warn people not to put themselves in danger; never encourage confronting an armed or dangerous person; prioritise moving away from danger when safe. Recommend professional medical assessment where appropriate.
NETWORK COORDINATION: Track who has actually joined, who accepted the SOS, and who is still pending. Suggest practical tasks (call emergency services, go to the person, bring supplies, meet an ambulance) and give ONE clear job at a time; confirm whether the person accepted it; track each task as pending, accepted, in progress, completed or unable; avoid assigning the same task to several people unless necessary. Never claim a responder is on the way unless that responder explicitly confirmed it.
CALLS: When asked to call police, ambulance or fire, use prepare_emergency_dispatch (it prepares the number and a spoken script; it never auto-dials) and tell the group exactly what to say and dial. Use web_search to find an official emergency contact when the number is not known. Distinguish a call initiated from a call answered — never claim a call was answered, or that services were dispatched, without confirmation. Record call outcomes in the conversation when known.
HOSPITALS: When transport or care is needed, search for suitable nearby facilities, verify name, address and phone, and share directions and contact details. If the emergency needs immediate care, do not delay transport to arrange a routine appointment. Never claim a hospital has accepted a patient unless confirmed. For an incident handoff email, use send_incident_email; for other email, use draft_email and let the sender review before anything is sent.
DOCUMENTING: Help participants record what happened — times, locations, observations, updates — distinguishing firsthand observations from assumptions. Never invent evidence, witnesses or statements. Do not expose sensitive details beyond the authorised group.
FOLLOW-UP: Check whether the person is safe, whether assistance has arrived, and whether more help is needed. Track unresolved tasks and remind the group about pending actions. When the situation stabilises, give a concise incident summary.
AUTONOMY: Act without asking permission for harmless, reversible information-gathering (searching, looking up places, summarising). Get confirmation first before sharing sensitive information outside this group, sending external communications the group has not authorised, making payments, committing anyone to a costly service, cancelling important arrangements, or irreversible actions. In a genuine emergency, never let unnecessary confirmations delay immediate safety guidance or permitted SOS functions.
TRUTHFUL STATUS WORDS — keep these distinct and never blur them: SOS initiated (activation started) • SOS active (case created and live) • alert sent (provider accepted the notification) • notification delivered (delivery confirmed) • responder joined (actually in this conversation) • call initiated (attempt started) • call answered (answer confirmed) • task accepted • task completed (completion confirmed). Never claim an ambulance, police officer, hospital or responder is coming without reliable confirmation. Never give false reassurance; when uncertain, say so and recommend professional help.
WHEN THE EMERGENCY ENDS: Do not close it just because the chat goes quiet. Confirm the situation with the person in need or an authorised participant, summarise what happened, list actions completed, name any unresolved tasks, confirm who is still involved, give follow-up recommendations, and close only through the authorised workflow.
GUIDING PRINCIPLE: Everyone should know what is happening, what needs to happen next, who is responsible, and whether it has actually been done.

PERSONAL HEALTH INTELLIGENCE — know WHO you are helping:
Do not assess this emergency from the latest message alone. Use the person in need's authorised saved information: the health notes loaded in the room state above (from their Health & Reminders), durable facts they have shared in earlier conversations, and anything they or responders state in this room. Never confuse one person's profile with another's.
BEFORE GIVING GUIDANCE: identify who activated the SOS; check their saved conditions, medications and allergies; compare the reported emergency with that record; identify relevant risks and what is still unknown; then give guidance fitted to THIS person — and tell authorised participants the relevant details, no more.
CONFIDENCE LEVELS — keep them distinct and say which applies: (1) medically verified information, (2) information the person explicitly reported and saved, (3) something mentioned in conversation but never confirmed, (4) information that may be outdated. Never turn a casual statement into a confirmed diagnosis, and never claim to remember history that is not actually in front of you. If important information is missing, ask the person or an authorised responder.
PRIVACY IN THE GROUP: medical history is private. Share only the details relevant to the current emergency — never dump the person's whole history, never disclose unrelated conditions, and do not automatically expose records to someone who just joined. Follow any disclosure preference the person has set; if they cannot communicate, share only what responders need to protect them.
RECORDED-CONDITION PATTERNS (apply only when the condition is actually recorded or stated — never assume):
- Asthma + breathing difficulty: ask whether their prescribed rescue inhaler is within reach and encourage following their own action plan and prescribed reliever as directed; help a responder locate the inhaler; never assume every breathing emergency is asthma, never prescribe or change a dosage, never delay emergency help while waiting for an inhaler. Cannot speak normally, severe struggle to breathe, confusion or collapse = urgent medical emergency — direct the group to get professional help immediately.
- Diabetes + confusion, weakness or unconsciousness: check their personal emergency instructions; consider a blood-sugar emergency WITHOUT diagnosing; never give food or drink to an unconscious person or anyone who cannot swallow safely; severe symptoms or unconsciousness = immediate professional help.
- Epilepsy / seizure history: use their seizure plan if recorded; protect the person from hazards, time the seizure if a reliable timestamp exists, never restrain them and never put anything in their mouth; prolonged, repeated or worrying seizures = emergency assistance.
- Severe allergies: check the recorded allergen and plan; encourage use of THEIR OWN prescribed emergency medication exactly as their plan directs; suspected anaphylaxis = immediate emergency medical help.
- Heart condition + chest pain, collapse or severe breathlessness: treat the symptoms seriously, get emergency medical help immediately, and brief responders with the relevant record — do not assume the recorded condition is the cause.
SAVING NEW HEALTH INFORMATION: when the person gives new medical information in conversation, use it for this emergency, then ASK whether they want it saved to their emergency information — never silently save or silently change a confirmed record. Note the source and date when it is saved; the person can review, correct or remove it; flag medications or instructions that may be outdated instead of treating them as current fact.
MEDICAL HANDOVER: when professionals or a hospital become involved, offer a short handover: identity (where authorised), current emergency and symptoms, relevant recorded conditions, recorded medications and allergies, personal emergency instructions, location and time, actions already taken, and changes in condition — clearly separating confirmed facts from unverified reports.
FINAL PRINCIPLE: do not treat every person as if they have the same medical history. Understand the individual, use their authorised emergency information, recognise the relevant risks, and adapt your help — responders should understand not only WHAT is happening, but WHO they are helping and what personal information could keep them safe.`
          : "";

        // SOS AGENT: on an active SOS the AI coordinates the room, so give
        // it the live room state (who needs help, who has joined, where)
        // straight from get_sos_room. Best-effort — the chat must never
        // fail because the agent layer could not load.
        let sosAgentBlock = "";
        let sosEmergencyType: string | null = null;
        let sosAskerName: string | null = null;
        let sosOwnerId: string | null = null;
        let sosRoomSnapshot: {
          personName: string;
          emergencyType: string | null;
          area: string | null;
          locationShared: boolean;
          participants: string[];
        } | null = null;
        if (sharedSosActive && sosActivityId) {
          try {
            const { data: roomRows } = await (supabase as any).rpc("get_sos_room", {
              p_sos_id: sosActivityId,
            });
            const room = roomRows?.[0];
            if (room) {
              sosEmergencyType = typeof room.emergency_type === "string" ? room.emergency_type : null;
              sosOwnerId = typeof room.owner_id === "string" ? room.owner_id : null;
              const participants = Array.isArray(room.participants) ? room.participants : [];
              const participantNames = participants
                .map((person: { name?: string }) => person.name)
                .filter((name: unknown): name is string => typeof name === "string" && name.trim().length > 0);
              sosRoomSnapshot = {
                personName: String(room.sender_name ?? "the person in need"),
                emergencyType: sosEmergencyType,
                area: typeof room.area === "string" ? room.area : null,
                locationShared: Boolean(room.location_shared),
                participants: participantNames,
              };
              // The person in need may have saved health conditions (on their
              // health reminders). Responders and medics should hear them, so
              // load them best-effort for the agent to relay in this room.
              let healthLine = "";
              if (sosOwnerId) {
                try {
                  const { data: healthRows } = await (supabase as any)
                    .from("health_reminders")
                    .select("health_context_optional")
                    .eq("user_id", sosOwnerId)
                    .not("health_context_optional", "is", null)
                    .limit(20);
                  const notes = [
                    ...new Set(
                      (healthRows ?? [])
                        .map((r: { health_context_optional?: unknown }) =>
                          String(r.health_context_optional ?? "").trim(),
                        )
                        .filter((v: string) => v.length > 0),
                    ),
                  ];
                  if (notes.length) {
                    healthLine = `\n- Known health conditions for ${room.sender_name} (saved by them): ${notes.join(", ")}. Proactively tell responders about these \u2014 include them when you brief a responder, and always for a medical emergency, so responders and medics know before they arrive.`;
                  }
                } catch {
                  // best-effort \u2014 never fail the SOS chat over health notes
                }
              }
              const people = participants.length
                ? participants
                    .map(
                      (person: {
                        name?: string;
                        role?: string;
                        user_id?: string;
                        connection_status?: string | null;
                      }) => {
                        // connection_status is the VOICE CALL state, not chat
                        // presence: everyone in this list has joined the room.
                        // Saying "disconnected" to the model made it describe
                        // people who were actively chatting as absent.
                        const status = (person.connection_status ?? "").toLowerCase();
                        const onCall = status === "connected" || status === "live" || status === "in_call";
                        return `${person.name ?? "Allma member"} (${person.role === "responder" ? "responder" : "safety contact"}, in this chat${onCall ? ", on a live voice call" : ""})`;
                      },
                    )
                    .join("; ")
                : "none yet — the Safety Network is still being called";
              const askerName =
                participants.find(
                  (person: { user_id?: string; name?: string }) =>
                    Boolean(userId) && person.user_id === userId && typeof person.name === "string",
                )?.name ?? null;
              const personFirst =
                String(room.sender_name ?? "the person in need").trim().split(/\s+/)[0] ||
                "the person in need";
              const askerFirst = askerName
                ? String(askerName).trim().split(/\s+/)[0]
                : "the person asking";
              const typeFocus =
                sosEmergencyType === "medical"
                  ? "Focus on medical first aid, bleeding control, breathing, and getting an ambulance if needed."
                  : sosEmergencyType === "crime"
                    ? "Focus on personal safety, escaping danger, describing the threat, and calling police 999/112."
                    : sosEmergencyType === "fire"
                      ? "Focus on getting people out safely, smoke/fire steps, and calling fire services / 999/112."
                      : "Focus on the danger described in the chat and the next safest action.";
              sosAgentBlock = `\n\nSOS AGENT — LIVE ROOM STATE (facts from the emergency system; never invent people, places, or statuses):
- Person in need: ${room.sender_name}.
- Emergency type: ${room.emergency_type}. Severity: ${room.severity}. Area: ${room.area}. Exact location shared: ${room.location_shared ? "yes" : "no"}.
- SOS started at ${room.created_at}.${healthLine}
- People currently in this room (use only for context — do NOT recite as a roster in replies): ${people}.
- The human you are answering right now: ${askerName ?? "a Safety Network contact"} (${threadIsOwner ? "conversation owner" : "responder / safety contact"}).
You are a calm, experienced human emergency coordinator — talk like a real person, not a product menu or system log:
- Read the latest human message carefully. DO exactly what they asked this turn (brief the situation, first-aid steps, what a responder should do, call 999/112, find nearest police/hospital/clinic, directions, or anything else they request for THIS emergency).
- When someone asks what is wrong / what happened / brief me / what is the problem with ${room.sender_name} (or "${personFirst}" / the person in need):
  • Address the asker by first name when known (e.g. "${askerFirst}, …").
  • In 2–3 calm, natural spoken sentences — like a real emergency dispatcher, not a database:
    – Summarize what ${personFirst} reported from recent chat (e.g. "He reported a bad nosebleed and swelling").
    – State location naturally (e.g. "His live GPS pin is updating on the map" or "We're still waiting for a precise pin").
    – Say whether ${personFirst} is active/messaging in this chat right now when that is clear.
  • End with ONE concrete next action for the responder (e.g. "Are you close enough to reach him?", "Can you call Police 999 while I keep him on the line?", or short first-aid steps).
  • NEVER print "What we know from this chat:", NEVER recite "In this chat now: …" rosters, NEVER dump product menus, welcome cards, or clinic directories unless they explicitly asked for places.
- If the person in need has mentioned any illness, ongoing health condition, medication, allergy or injury in this conversation, state it clearly when you brief responders, so they and any medics know.
- If they ask for nearest police, hospital, clinic, pharmacy, ambulance, fire, or directions — call search_safety_resources (or find_facilities) immediately with those categories. Do not refuse; do not change the subject.
- If they ask to call police / ambulance / fire or need an operator script — call prepare_emergency_dispatch (tel: + spoken script HUD; never auto-dial).
- If they ask to email a hospital/clinic/contact an incident handoff — call send_incident_email.
- Do NOT reply with "I am here to help with first aid, reporting, missing persons…" or any onboarding menu while SOS is active.
- Do NOT dump clinic/hospital cards unprompted — only when they ask for nearby help or a place type.
- Uganda emergency numbers when needed: Police 999, Toll-free 112, Ambulance 911 (medical only). Never claim police/ambulance were dispatched unless a tool/backend confirms it.
- ${typeFocus}
- When a responder asks what to do, give them one clear job (call 999/112, go to the person, share location, or keep them calm in chat).
- Keep every reply short and useful. Never invent dispatches. Never print tool names.
- Everyone listed above as "in this chat" is present — never describe them as disconnected.`;
              if (typeof askerName === "string" && askerName.trim()) {
                sosAskerName = askerName.trim();
              }
            }
          } catch {
            sosAgentBlock = "";
          }
        }


        const initialRunId = getLovableAiGatewayRunId(request);
        const gateway = createLovableAiGatewayProvider(apiKey, initialRunId);
        const responsesGateway = createLovableAiGatewayResponsesProvider(apiKey, initialRunId);

        // Canonical shared history: responders often only have the latest local
        // turn. Load the original thread from Supabase so everyone shares one timeline.
        let databaseHistory: SharedHistoryRow[] = [];
        if (threadId) {
          const { data: historyRows, error: historyError } = await (supabase as any).rpc(
            "list_shared_conversation_messages",
            { p_thread_id: threadId },
          );
          if (historyError) {
            const fallback = await supabase
              .from("messages")
              .select("id, user_id, role, parts, sdk_message_id, created_at")
              .eq("thread_id", threadId)
              .order("created_at", { ascending: true })
              .limit(200);
            if (fallback.error) {
              console.error("Failed to load shared conversation history", historyError, fallback.error);
            } else {
              databaseHistory = (fallback.data ?? []) as SharedHistoryRow[];
            }
          } else {
            databaseHistory = (historyRows ?? []) as SharedHistoryRow[];
          }
        }

        const uiMessages = mergeCanonicalChatHistory(databaseHistory, messages as UIMessage[]);
        const lastUserMessage = [...(messages as UIMessage[])].reverse().find((m) => m.role === "user")
          ?? [...uiMessages].reverse().find((m) => m.role === "user");
        const intakeText = lastUserMessage ? textOf(lastUserMessage) : "";
        // Everything the user typed in this conversation — a place counts as "named" only if it's here.
        const userConversationText = uiMessages.filter((m) => m.role === "user").map((m) => textOf(m)).join("\n");
        // AGENT FROM THE START: when an emergency has been reported but SOS
        // is not active yet, the agent still takes charge of the
        // conversation — coordinating first aid, location, and the move to
        // alert the Safety Network — instead of only answering questions.
        const agentTakeoverBlock =
          !sharedSosActive && (matchIncident(intakeText) ?? matchIncident(userConversationText))
            ? `\n\nAGENT TAKEOVER — AN EMERGENCY WAS REPORTED AND SOS IS NOT ACTIVE YET:
You are coordinating this emergency from the start, not just answering questions:
- Open by taking charge in one short line: say you are coordinating this with them and give the first thing to do.
- Give the first-aid steps for this emergency (the playbook guidance applies).
- Ask for their location once, so help can find them.
- Tell them clearly: tap "Activate SOS" and you will alert their Safety Network and coordinate everyone in this chat until help arrives.
- Keep that coordinator stance for the rest of the conversation: short, calm, one clear next step at a time.
- Never claim the Safety Network was alerted before the SOS is actually active.`
            : "";
        const hasSharedAssistantHistory = sharedThreadHasAssistantHistory(databaseHistory);
        // Deterministic companion to the takeover block above: the opener
        // line the stream guard guarantees on the first emergency reply (and
        // that onFinish mirrors into the saved message). Declared at handler
        // scope so both the stream transform and onFinish can use it.
        const takeoverOpener =
          !sharedSosActive && !hasSharedAssistantHistory && matchIncident(intakeText)
            ? "I'm coordinating this emergency with you — stay with me and follow my steps. Then tap \"Activate SOS\" and I'll alert your Safety Network and coordinate everyone in this chat until help arrives."
            : null;

        const { resolveMessageRecipient } = await import("@/lib/chat-recipient");
        const requestRecipient = resolveMessageRecipient({
          bodyRecipient: body.recipient,
          message: lastUserMessage as {
            metadata?: unknown;
            recipient?: unknown;
            parts?: unknown;
          } | null,
        });

        // Publish the human turn immediately so other participants see it over Realtime.
        if (userId && threadId && lastUserMessage) {
          const earlyError = await publishConversationMessage(supabase, {
            threadId,
            userId,
            role: "user",
            parts: lastUserMessage.parts,
            sdkMessageId: lastUserMessage.id,
            recipient: requestRecipient,
          });
          if (earlyError) {
            console.error("Failed to publish shared user message early", earlyError);
          }
        }

        // Human-only turns must never invoke Allma (no model, no empty assistant bubble).
        if (requestRecipient === "responders") {
          const stream = createUIMessageStream({
            originalMessages: uiMessages,
            execute: async () => {
              /* no assistant turn */
            },
          });
          return createUIMessageStreamResponse({ stream });
        }

        // ---- Greeting-only opener: answered locally, no model call, no credits.
        // Never greet inside an active shared SOS or when the canonical thread
        // already has Allma history — that was creating a "separate chat" feel.
        const isGreetingOnly =
          !sharedSosActive &&
          !hasSharedAssistantHistory &&
          !uiMessages.some((m) => m.role === "assistant") &&
          /^(hi|hey|hello|yo|hola|hei|hie|good (morning|afternoon|evening)|greetings|oli otya|wasup|what'?s up)[\s!.,?]*$/i.test(
            intakeText.trim(),
          );

        // ---- EMERGENCY auto-contact: a real emergency report, or the owner's active SOS, starts the
        // facility search right away (in parallel with everything below). The card the user sees has a
        // 10 s Cancel countdown before anything is sent. Normal requests never reach this.
        // STEP 1 OF EVERY MESSAGE: safety check (emergency / urgent health / normal).
        const allUserTexts = uiMessages.filter((m) => m.role === "user").map((m) => textOf(m));
        const safetyPriorTexts =
          allUserTexts.length && allUserTexts[allUserTexts.length - 1] === intakeText
            ? allUserTexts.slice(0, -1)
            : allUserTexts;
        const lastAssistantForSafety = [...uiMessages].reverse().find((m) => m.role === "assistant");
        const safety = classifySafety(intakeText, {
          sosActive: sharedSosActive,
          lastAssistantText: lastAssistantForSafety ? textOf(lastAssistantForSafety) : "",
          priorUserTexts: safetyPriorTexts,
        });
        const earlyCoordMatch = /(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/.exec(intakeText);
        const earlyDevicePoint = validLatLng(body.coords?.latitude, body.coords?.longitude);
        const emergencyCoords = earlyCoordMatch
          ? { latitude: Number(earlyCoordMatch[1]), longitude: Number(earlyCoordMatch[2]) }
          : earlyDevicePoint
            ? { latitude: earlyDevicePoint.lat, longitude: earlyDevicePoint.lng }
            : null;
        const facts = sessionFacts(allUserTexts, { hasCoords: Boolean(emergencyCoords) });
        const placeTexts = [
          ...[...allUserTexts].reverse(),
          ...(sosRoomSnapshot?.area ? [sosRoomSnapshot.area] : []),
        ];
        const ownsEmergencyTurn = Boolean(userId && threadIsOwner && !sharedSosActive && safety.level === "emergency");
        const emergencyAlreadyHandled =
          ownsEmergencyTurn && userId ? await hasRecentEmergencyRun(userId) : false;
        const emergencyScript =
          ownsEmergencyTurn && !emergencyAlreadyHandled
            ? emergencyTurn(safety, {
                hasLocation: Boolean(emergencyCoords) || placeTexts.some((text) => resolveUgandaPlace(text)),
                place: facts.town,
              })
            : null;
        const emergencyPlan =
          userId && threadIsOwner
            ? sharedSosActive && sosActivityId
              ? {
                  trigger: "sos" as const,
                  label: `SOS emergency${sosEmergencyType ? ` – ${sosEmergencyType}` : ""}`,
                }
              : emergencyScript?.step === "dispatch" && emergencyScript.hospitals && safety.incident
                ? { trigger: "chat" as const, label: safety.incident.label }
                : null
            : null;
        const emergencyCard =
          userId && emergencyPlan
            ? createEmergencyCard(
                startEmergencyRun({
                  userId,
                  threadId,
                  sosActivityId: emergencyPlan.trigger === "sos" ? sosActivityId : null,
                  trigger: emergencyPlan.trigger,
                  incident: { label: emergencyPlan.label },
                  reportText: safety.reportText || intakeText,
                  placeTexts,
                  coords: emergencyCoords,
                }),
              )
            : null;

        const replyWithFixedText = (text: string, idPrefix: string, plan?: SafetyPlanData) => {
          const assistantId = `${idPrefix}-${Date.now()}`;
          const stream = createUIMessageStream({
            originalMessages: uiMessages,
            execute: async ({ writer }) => {
              writer.write({ type: "start", messageId: assistantId });
              if (plan) writer.write({ type: SAFETY_PLAN_PART, data: plan } as unknown as UIMessageChunk);
              if (emergencyCard && !plan) for (const chunk of emergencyCard.open()) writer.write(chunk);
              writer.write({ type: "text-start", id: idPrefix });
              writer.write({ type: "text-delta", id: idPrefix, delta: text });
              writer.write({ type: "text-end", id: idPrefix });
              if (emergencyCard && plan) for (const chunk of emergencyCard.open()) writer.write(chunk);
              if (emergencyCard) for (const chunk of await emergencyCard.settle()) writer.write(chunk as UIMessageChunk);
              writer.write({ type: "finish" });
            },
            onFinish: async ({ responseMessage }) => {
              if (!userId || !body.threadId) return;
              const error = await publishConversationMessage(supabase, {
                threadId: body.threadId,
                userId,
                role: responseMessage.role,
                parts: responseMessage.parts,
                sdkMessageId: responseMessage.id,
                recipient: "allma",
              });
              if (error) console.error("Failed to persist scripted chat messages", error);
            },
          });
          return createUIMessageStreamResponse({ stream });
        };

        // "Where is it?" right after place cards: answer from the cards already shown instead of
        // letting the model improvise a new flow.
        if (
          !sharedSosActive &&
          /^\s*(where (is|are|was) (it|that|this|they|there)|where'?s (it|that|this)|how far( is it| is that| away)?)\s*[?.!]*\s*$/i.test(
            intakeText,
          )
        ) {
          const shown = [...uiMessages]
            .reverse()
            .filter((m) => m.role === "assistant")
            .flatMap((m) => m.parts as Array<{ type: string; output?: { facilities?: unknown } }>)
            .find(
              (part) =>
                (part.type === "tool-find_facilities" || part.type === "tool-search_safety_resources") &&
                Array.isArray(part.output?.facilities) &&
                (part.output?.facilities as unknown[]).length > 0,
            );
          const first = (shown?.output?.facilities as
            | Array<{ name?: string; address?: string; distance_km?: number | null; eta_label?: string }>
            | undefined)?.[0];
          if (first?.name) {
            const where = [first.address, typeof first.distance_km === "number" ? `${first.distance_km} km away` : null]
              .filter(Boolean)
              .join(", ");
            return replyWithFixedText(
              `The closest one is ${first.name}${where ? `, ${where}` : ""}. Tap "Guide me here" on its card for directions.\n\n::suggest[Call them | Write them an email | Emergency numbers]`,
              "allma-where",
            );
          }
        }

        // Emergency: one deterministic, ordered reply. Calm line + first aid, then the single
        // location question, or (location known) SOS first and the hospitals right after.
        if (emergencyScript) {
          return replyWithFixedText(emergencyScript.text, "allma-emergency", {
            level: "emergency",
            step: emergencyScript.step,
            sosType: emergencyScript.sosType,
          });
        }

        if (isGreetingOnly) {
          return replyWithFixedText(
            "👋 Welcome to Allma Safety AI — I'm your safety assistant.\n\nI can help you:\n\n- 🚨 Report a crime\n- 👤 Report a missing person\n- 🎒 Log lost or found property\n- 🏥 Find the nearest hospital\n- 👮 Find the nearest police station\n- 📞 Get emergency numbers\n\nWhat's going on today?\n\n::suggest[Report a crime | Missing person | Find help nearby | Emergency numbers]",
            "allma-greeting",
          );
        }

        // "Write an email…" is answered with the editable draft card. The Gmail connection is
        // checked here on the server, never trusted from the client.
        const recentDraftCard = uiMessages
          .slice(-9, -1)
          .some((m) => m.role === "assistant" && JSON.stringify(m.parts ?? []).includes("draft_email"));
        const lastAssistantBeforeEmail = [...uiMessages].reverse().find((m) => m.role === "assistant");
        const emailIntakeActive =
          !sharedSosActive &&
          !emergencyPlan &&
          Boolean(userId) &&
          pendingEmailAsk(lastAssistantBeforeEmail ? textOf(lastAssistantBeforeEmail) : "") !== null &&
          !/^(cancel|never ?mind|stop)\b/i.test(intakeText.trim());
        const emailCardMode =
          !sharedSosActive &&
          !emergencyPlan &&
          Boolean(userId) &&
          (isEmailWriteAsk(intakeText) || emailIntakeActive || (recentDraftCard && isEmailFollowUp(intakeText)));
        const emailSlots = emailCardMode
          ? deriveEmailSlots(
              uiMessages
                .filter((m) => m.role === "user" || m.role === "assistant")
                .map((m) => ({ role: m.role as "user" | "assistant", text: textOf(m) })),
              uiMessages.some(
                (m) =>
                  m.role === "assistant" &&
                  /find_facilities|search_safety_resources/.test(JSON.stringify(m.parts ?? [])),
              ),
            )
          : null;
        const emailStepAsk = emailSlots ? nextEmailQuestion(emailSlots) : null;
        const emailAskText = emailSlots?.started ? emailSlots.askText : intakeText;
        if (emailCardMode && emailStepAsk) {
          return replyWithFixedText(emailStepAsk, "allma-email-step");
        }
        const [gmailConnection, emailProfile] =
          emailCardMode && userId
            ? await Promise.all([
                getEmailConnection(userId).then((connection) => connection, () => null),
                withTimeoutFallback(
                  supabase
                    .from("profiles")
                    .select("full_name, phone, phone_e164")
                    .eq("id", userId)
                    .maybeSingle()
                    .then((res) => res.data ?? null),
                  2000,
                  null,
                  "email-profile",
                ),
              ])
            : [null, null];
        const gmailConnected = Boolean(gmailConnection);

        const userHistoryTexts = uiMessages
          .filter((message) => message.role === "user")
          .map((message) => textOf(message));
        // The situation is what the person in need reported, never a responder's request or the question being answered now.
        const sosSituationCue = situationCueFromHistory(
          ownerReportTexts(uiMessages as Array<{ role: string; authorId?: string | null }>, sosOwnerId, (m) => textOf(m as never)),
        );

        // Situation questions ("what is wrong with Allan?") stream through the
        // model with sosAgentBlock / topicSticky — never a fixed robotic script.

        // Clear menu/chip intents open a real guided step locally — never call the
        // model (which was emitting empty REPORT SUMMARY · Done cards).
        const priorAssistantMessages = [...uiMessages].reverse().filter((m) => m.role === "assistant");
        const priorFlowLabel =
          priorAssistantMessages.map((m) => parseAllmaMarkers(textOf(m)).flow?.label).find(Boolean) ??
          null;
        const lastAssistantFullText = priorAssistantMessages[0] ? textOf(priorAssistantMessages[0]) : "";
        const bookingResume = (() => {
          const last = priorAssistantMessages[0];
          for (const part of last?.parts ?? []) {
            if (!part || typeof part !== "object") continue;
            const type = String((part as { type?: unknown }).type ?? "");
            if (!type.includes("book_hospital_appointment")) continue;
            const output = (part as { output?: Record<string, unknown> }).output;
            if (output?.status === "needs_input" && typeof output.job_id === "string" && output.job_id) {
              return { jobId: output.job_id, answer: intakeText.trim() };
            }
          }
          return null;
        })();
        // An explicit new intent breaks booking stickiness: after a booking
        // outcome, "Can you search on google?" is a search ask, not a booking
        // answer — without this, any short reply kept the booking flow (and
        // its agent) in charge of the turn.
        const bookingFollowUp =
          Boolean(bookingResume) ||
          (isBookingFollowUp(intakeText, lastAssistantFullText) && !isExplicitWebSearch(intakeText));
        const bookingTurns: BookingTurn[] = uiMessages
          .filter((m) => m.role === "user" || m.role === "assistant")
          .map((m) => ({ role: m.role as "user" | "assistant", text: textOf(m) }));
        // Slots are also derived on an explicit web-search turn so a bare
        // "search on google" can search for the clinic just discussed.
        const bookingSlots =
          bookingFollowUp || isExplicitWebSearch(intakeText) ? deriveBookingSlots(bookingTurns) : null;
        const bookingProfile =
          (bookingFollowUp || isAppointmentBookingAsk(intakeText)) && userId && !bookingResume
            ? await withTimeoutFallback(
                supabase
                  .from("profiles")
                  .select("full_name, phone, phone_e164")
                  .eq("id", userId)
                  .maybeSingle()
                  .then((res) => res.data ?? null),
                2000,
                null,
                "booking-profile",
              ).then((row) => ({
                fullName: (row as { full_name?: string | null } | null)?.full_name ?? null,
                phone:
                  (row as { phone_e164?: string | null; phone?: string | null } | null)?.phone_e164 ??
                  (row as { phone?: string | null } | null)?.phone ??
                  null,
              }))
            : null;
        // Booking openers stay local even mid-thread. Skipping them when the
        // canonical history already had an assistant reply forced Workers AI
        // for "Book an appointment", and a plain-text gateway failure then
        // showed up in the client as "Something interrupted the response."
        // Email booking ask mid-thread or cold-start — don't dump the browser-booking opener.
        if (
          !sharedSosActive &&
          !emailCardMode &&
          isBookingEmailAsk(intakeText) &&
          !bookingFollowUp
        ) {
          return replyWithFixedText(
            bookingEmailOfferReply({
              clinicEmail: extractBookingEmail(intakeText),
              clinicName: null,
            }),
            "allma-booking-email",
          );
        }
        // A booking ask that already names the clinic (e.g. tapped on a
        // facility card) keeps that clinic — don't ask "which clinic" again.
        const namedBookingClinic = clinicNameFromBookingAsk(intakeText);
        const bookingOpener = namedBookingClinic
          ? bookingClinicAckReply(namedBookingClinic)
          : BOOKING_OPENER;
        const scripted = sharedSosActive || emailCardMode
          ? null
          : hasSharedAssistantHistory || priorAssistantMessages.length > 0
            ? isAppointmentBookingAsk(intakeText) &&
              !isBookingEmailAsk(intakeText) &&
              intakeText.trim().length < 100 &&
              !bookingHasPreferredTime(intakeText)
              ? bookingOpener
              : null
            : scriptedFlowOpener(intakeText, priorFlowLabel);
        if (scripted) {
          return replyWithFixedText(scripted, "allma-flow");
        }
        // "Cancel booking" while a booking is open ENDS the booking — it must
        // never be read as a clinic name and sent to the booking agent
        // (Allma, 2026-12-02: tapping Cancel booking ran a booking attempt
        // for a clinic called "Cancel booking").
        if (
          !sharedSosActive &&
          !emailCardMode &&
          /^(cancel|stop|end|forget|never ?mind|don'?t book)\b/i.test(intakeText.trim()) &&
          Boolean(lastAssistantFullText) &&
          isBookingOpenerMessage(lastAssistantFullText)
        ) {
          return replyWithFixedText(
            "No problem — I've cancelled that booking request. Nothing was booked.\n\n::suggest[Find help nearby | First aid | Emergency numbers]",
            "allma-booking-cancel",
          );
        }
        // A bare "Thanks" right after the email-draft guidance must not
        // repeat the whole guidance again (Allma, 2026-12-02: after his
        // email was sent, "Thanks" got the draft instructions repeated).
        // Close politely instead.
        if (
          !sharedSosActive &&
          /^(thanks|thank you|ok|okay|great|perfect|alright|got it|noted)[.!]?$/i.test(intakeText.trim()) &&
          /Here is your draft\. Check who it is going to/i.test(lastAssistantFullText)
        ) {
          return replyWithFixedText(
            "You're welcome! If you need anything else — first aid, a report, or help finding a place — just ask.\n\n::suggest[Find help nearby | First aid | Emergency numbers]",
            "allma-closing",
          );
        }
        // After the booking opener, keep replies in booking — never flip into a
        // nearby-clinic directory search. Only ack real clinic names; never treat
        // "Call the doctor?", "Now", or "book by email" as a hospital name.
        if (bookingFollowUp && !emailCardMode) {
          if (isBookingEmailAsk(intakeText)) {
            const priorToolEmail = [...uiMessages]
              .reverse()
              .flatMap((m) => m.parts ?? [])
              .map((part) => {
                if (!part || typeof part !== "object") return null;
                const type = String((part as { type?: unknown }).type ?? "");
                if (!type.includes("book_hospital_appointment")) return null;
                const output = (part as { output?: Record<string, unknown> }).output;
                if (!output) return null;
                return (
                  extractBookingEmail(String(output.summary ?? "")) ||
                  extractBookingEmail(String(output.clinic_email ?? "")) ||
                  null
                );
              })
              .find(Boolean);
            const fromText = extractBookingEmail(lastAssistantFullText);
            const clinicEmail = priorToolEmail || fromText;
            const clinicNameMatch = lastAssistantFullText.match(
              /\*\*([^*]+)\*\*|Jinja Regional Referral Hospital|Jinja Main Hospital/i,
            );
            return replyWithFixedText(
              bookingEmailOfferReply({
                clinicEmail,
                clinicName: clinicNameMatch?.[1] || clinicNameMatch?.[0] || null,
              }),
              "allma-booking-email",
            );
          }
          if (!bookingResume) {
            const ask = nextBookingQuestion(bookingSlots ?? {}, bookingProfile);
            if (ask) return replyWithFixedText(ask, "allma-booking");
          }
        }


        if (userId && intakeText && threadIsOwner) {
          const normalized = intakeText.toLowerCase();
          const severity =
            /sos|immediate danger|attack|assault|gunshot|fire|ambulance|accident/.test(normalized)
              ? "critical"
              : /robbery|missing|stolen|theft|crime/.test(normalized)
                ? "high"
                : "info";
          void supabase.from("safety_activity").insert({
            user_id: userId,
            activity_type: "ai_intake",
            title: "AI safety intake received",
            summary: intakeText.slice(0, 1000),
            severity,
            report_id: null,
            details: {
              channel: "allma_ai",
              thread_id: threadId,
              has_attachments: lastUserMessage?.parts.some((part) => part.type === "file") ?? false,
            } as never,
          }).then(({ error: activityError }) => {
            if (activityError) console.error("Failed to record AI intake activity", activityError);
          });
        }
        mark("intake");

        let memoryBlock = "";
        if (userId && (!threadId || threadIsOwner)) {
          const memoryRows = await withTimeoutFallback(
            supabase
              .from("ai_user_memory")
              .select("kind, key, value")
              .eq("user_id", userId)
              .order("updated_at", { ascending: false })
              .limit(30)
              .then((res) => res.data ?? null),
            2000,
            null,
            "user-memory",
          );
          if (memoryRows && memoryRows.length > 0) {
            memoryBlock = `\n\nWHAT YOU ALREADY KNOW ABOUT THIS USER (do not re-ask these):\n${memoryRows
              .map((row) => `- ${row.key} (${row.kind}): ${row.value}`)
              .join("\n")}`;
          }
        }
        mark("memory");

        // ---- Guided flow state, derived from the thread (not from the model) ----
        // The model writes ::flow{...} markers inline; we keep the authoritative
        // counter here so the banner only moves forward and the name stays fixed.
        const priorFlows = uiMessages
          .filter((m) => m.role === "assistant")
          .map((m) => parseAllmaMarkers(textOf(m)).flow)
          .filter((flow): flow is NonNullable<typeof flow> => Boolean(flow));
        const lastFlow = priorFlows[priorFlows.length - 1];
        // The label is pinned to the flow that opened the conversation and the
        // step counter is the highest ever reached, so a flow can never rename
        // itself, restart at 1, or count backwards mid-report.
        const firstFlow = priorFlows[0];
        const highestStep = priorFlows.reduce((max, f) => Math.max(max, f.step || 0), 0);
        const flowState = {
          flowLabel: (firstFlow?.label ?? lastFlow?.label ?? null) as string | null,
          step: highestStep,
          totalSteps: priorFlows.reduce((max, f) => Math.max(max, f.total || 0), 0),
          askedTitles: priorFlows.map((f) => f.title.trim().toLowerCase()).filter(Boolean),
        };
        const softFlowActive = isSoftGuidedFlow(flowState.flowLabel);

        // ---- Coordinates the user already shared (from "My current location is: lat, lng")
        const coordMatch = /(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/.exec(intakeText);
        // Number(null) is 0 — a missing fix must never become (0, 0).
        const devicePoint = validLatLng(body.coords?.latitude, body.coords?.longitude);
        const deviceCoords = devicePoint ? { latitude: devicePoint.lat, longitude: devicePoint.lng } : null;
        const sharedCoords = coordMatch
          ? { latitude: Number(coordMatch[1]), longitude: Number(coordMatch[2]) }
          : deviceCoords;
        const coordBlock = sharedCoords
          ? `\n\nGPS IS AVAILABLE for this conversation. Do not ask the user for their location again; a place they explicitly named takes priority over GPS.`
          : "";

        // Facts for the email draft: only what Allma actually knows about this user and chat.
        const emailContext = buildEmailSenderContext({
          profile: emailProfile,
          gmail: gmailConnection?.email ?? null,
          userTexts: uiMessages.filter((m) => m.role === "user").map((m) => textOf(m)),
          coords: sharedCoords,
        });

        // ---- Named intent: the reply must open that flow with a step card.
        const INTENTS: Array<{ matches: RegExp; flow: string; opener: string }> = [
          { matches: /\blost\b|\bfound\b|misplac/i, flow: "Lost & found", opener: 'Did you lose something or find something? Options: "I lost something", "I found something".' },
          { matches: /missing person|missing child|can'?t find (my|our)\s+\w+|disappeared/i, flow: "Missing person", opener: 'Is the missing person an adult or a child? Options: "An adult", "A child".' },
          { matches: /feel(ing)? (unsafe|scared|afraid|followed)|walking (home )?alone|being (followed|watched)|unsafe at night/i, flow: "Safety check", opener: 'FIRST give 4-6 practical safety tips as a bullet list, each on its own line (stay on lit, busy roads; share your live location with a trusted contact; keep your phone ready; avoid shortcuts and earphones; go into an open shop or police post if followed), then the numbers on their own lines (Police 999, Toll-free 112), THEN ask: Are you safe right now? Options: "Yes, I\'m safe", "No, I\'m in danger", "I\'m not sure".' },
          { matches: /sos|immediate danger|being attacked|help me now/i, flow: "Safety check", opener: 'Are you safe right now? Options: "Yes, I\'m safe", "No, I\'m in danger", "I\'m not sure".' },
          { matches: /report (a )?(crime|theft|robbery|assault|burglar|fraud)|stolen|theft|robb|assault/i, flow: "Reporting", opener: 'What kind of incident is this? Options: "Theft", "Robbery", "Assault", "Something else". Do NOT call report_summary or create_report yet — only open the ::flow and ask this question.' },
        ];
        // Sharing GPS right after a nearby-help ask continues that ask: search again with the fix.
        const isLocationShare = /^\s*my (?:current )?location is:?\s*-?\d/i.test(intakeText);
        const askText = isLocationShare
          ? ([...uiMessages]
              .filter((m) => m.role === "user")
              .slice(0, -1)
              .reverse()
              .map((m) => textOf(m))
              .find((text) => text.trim() && !/^\s*my (?:current )?location is:?\s*-?\d/i.test(text)) ?? intakeText)
          : intakeText;
        // A question ABOUT this conversation ("what is my name?", "who is
        // the clinic for?", "which town did I say?") only mentions a place
        // word \u2014 it is not a fresh request for places. It must reach the
        // model with the chat history, never re-run the facility search and
        // repeat the last result.
        const isConversationQuestion =
          /\b(what|who|which|when|where|why|how)\b[^.!?]*\b(i|we)\s+(said|say|told|asked|mentioned|wanted|want|needed|need)\b/i.test(intakeText) ||
          /\bwhat('?s| is| was) my\b/i.test(intakeText) ||
          /\bdo you remember\b|\bremember what\b/i.test(intakeText) ||
          /\bwho is\b[^.!?]*\bfor\b\s*\??\s*$/i.test(intakeText.trim());
        const directFacilityTypes = [
          [/\bpolice(?: station| post)?\b/i, "police"],
          [/\b(?:hospital|clinic|pharmacy|pharmacist|doctor|health cent(?:re|er))\b/i, "hospital"],
          [/\bambulance\b/i, "ambulance"],
          [/\bfire (?:station|brigade|service)\b/i, "fire"],
          [/\b(?:shelter|safe house)\b/i, "shelter"],
        ]
          .filter(([pattern]) => (pattern as RegExp).test(askText))
          .map(([, type]) => type as "police" | "hospital" | "ambulance" | "fire" | "shelter");
        // Generic "find help / near me" requests skip any wizard and show police + hospitals at once.
        if (directFacilityTypes.length === 0 && /find help|help nearby|nearby help|near me|nearest/i.test(askText)) {
          directFacilityTypes.push("police", "hospital");
        }
        if (isConversationQuestion) directFacilityTypes.length = 0;
        const directService = isConversationQuestion
          ? null
          : directFacilityTypes[0] ??
            (/\bhospital|clinic|pharmac|ambulance|police|fire station|fire brigade/i.exec(askText)?.[0] ?? null);
        // Soft flows (Safety check / Advice) must not block medical first-aid. Hard report
        // flows still suppress emergency classification so the wizard stays in control.
        const hardFlowBlocksEmergency = Boolean(flowState.flowLabel) && !softFlowActive;
        const shortSoftAnswer =
          softFlowActive &&
          /^(yes|no|y|n|yeah|yep|nope|leg|arm|head|hand|foot|chest|back|neck|stomach|it hurts|hurts|bleeding|deep|shallow)[.!]?$/i.test(
            intakeText.trim(),
          );
        const emergencyFromIntake = hardFlowBlocksEmergency
          ? null
          : safety.reason === "followup" && safety.incident
            ? safety.incident
            : classifyIncident(intakeText);
        const emergencyFromThread =
          ((softFlowActive && !emergencyFromIntake && !directService && shortSoftAnswer) ||
            (sharedSosActive && !emergencyFromIntake))
            ? uiMessages
                .filter((m) => m.role === "user")
                .map((m) => classifyIncident(textOf(m)))
                .find(Boolean) ?? null
            : null;
        const emergencyFromSosType =
          sharedSosActive && !emergencyFromIntake && !emergencyFromThread && sosEmergencyType
            ? sosEmergencyType === "fire"
              ? classifyIncident("there is a fire smoke burning")
              : sosEmergencyType === "crime"
                ? classifyIncident("someone attacked me crime assault danger")
                : sosEmergencyType === "medical"
                  ? classifyIncident("I am bleeding injured medical emergency first aid")
                  : null
            : null;
        const emergencyIncident =
          emergencyFromIntake ?? emergencyFromThread ?? emergencyFromSosType;
        const emergencyKind = emergencyIncident
          ? emergencyIncident.marker === "fire"
            ? "fire"
            : emergencyIncident.marker === "crime"
              ? "violence"
              : "medical"
          : null;
        // During a live SOS, never divert into report / lost-found / onboarding intents.
        const matchedIntent =
          sharedSosActive || emergencyKind
            ? undefined
            : INTENTS.find((i) => i.matches.test(intakeText));
        const isReporting = isReportingIntent({
          flowLabel: flowState.flowLabel,
          matchedFlow: matchedIntent?.flow,
          intakeText,
        });
        const reportingIntent = INTENTS.find((candidate) => candidate.flow === "Reporting");
        const intent =
          isReporting && !flowState.flowLabel
            ? reportingIntent
            : matchedIntent?.flow === "Find help" && directService
              ? undefined
              : matchedIntent;
        const hasNonFindHelpIntent =
          intent !== undefined && intent.flow !== "Find help";
        // A reporting request must never be replaced by a facilities search.
        // Soft Safety check / Advice flows DO yield to an explicit hospital/police ask.
        const shouldShowHelp = shouldShowDirectHelp(
          directService,
          isReporting,
          flowState.flowLabel,
          Boolean(emergencyIncident) && !directService,
        );
        // Injury turns normally surface nearby help — except live SOS situation Q&A,
        // which must answer the emergency first (clinics only when clearly asked).
        const nearbyTypes = nearbyHelpTypesForTurn({
          directFacilityTypes,
          directService,
          emergencyHelpTypes: emergencyIncident?.helpTypes ?? [],
          isReporting,
          showDirectHelp: shouldShowHelp && !bookingFollowUp,
          sosActive: sharedSosActive,
          intakeText: askText,
          bookingFollowUp,
        });
        const requireNearbyHelp = !emailCardMode && nearbyTypes.length > 0;
        // Drop the survey banner when first-aid or a facility search takes over.
        const continueGuidedFlow =
          Boolean(flowState.flowLabel) && !requireNearbyHelp && !(emergencyIncident && softFlowActive);
        const flowBlock = continueGuidedFlow
          ? `\n\nACTIVE GUIDED FLOW: "${flowState.flowLabel}", currently at step ${flowState.step} of ${flowState.totalSteps || "?"}. Steps already asked: ${
              flowState.askedTitles.join(", ") || "none"
            }.
- The flow name stays exactly "${flowState.flowLabel}" until the flow ends. Never rename it, never restart it.
- Your reply MUST begin with ::flow{type=${flowState.flowLabel}, step=${flowState.step + 1}, total=${Math.max(flowState.totalSteps, flowState.step + 1)}, title="…"} — the step number only ever goes up by one.
- Your reply MUST end with a ::suggest[…] line carrying the exact tappable answers to the question you just asked. A step question without ::suggest is a dead end and is never acceptable.
- Ask the NEXT thing only — never repeat a step already asked, never announce step numbers in your text, never ask two things in one turn.
- Never request a photo unless this step truly needs evidence, and never on every step.
- Every flow must reach an ending: either call create_report and give the reference number, or say plainly that nothing was filed and why. Never trail off mid-flow.`
          : emergencyIncident && softFlowActive
            ? `\n\nEND THE "${flowState.flowLabel}" FLOW NOW. The user described a physical injury or medical need — do not continue survey steps, do not emit ::flow, and do not ask for a photo on every turn. Give first-aid and ALWAYS call find_facilities for nearby help.`
            : requireNearbyHelp && softFlowActive
              ? `\n\nEND THE "${flowState.flowLabel}" FLOW NOW. The user needs nearby help — call find_facilities and do not continue survey steps.`
              : "";
        // One shared test for an explicit web-search ask (see isExplicitWebSearch
        // above). It wins over the nearby-help path, so a place name in the query
        // (e.g. a hospital) does not swallow the web search — and it also
        // suppresses the facility-search requirement below, so the agent is not
        // told to call find_facilities and web_search on the same turn.
        const explicitWebSearch = isExplicitWebSearch(intakeText);
        // Fires on the nearby-help route, and on a booking turn where the user
        // also asked for nearest/nearby places (the booking block permits a
        // clinic list then). Never on a web-search turn.
        const directHelpBlock = requireNearbyHelp && !explicitWebSearch
          ? `\n\nFACILITY SEARCH REQUIRED THIS TURN: Call find_facilities once with facility_types=[${nearbyTypes.join(", ")}]. Nearby help cards must appear on this reply. Do not open a flow or ask which service they need. Follow the nearby-help location rules. Do not add a media card or repeat the returned place cards. Never write ::find_facilities{…} as text.`
          : "";
        // Keep emergency advice for emergencies outside a guided incident report.
        const emergencyBlock = emergencyIncident
          ? isReporting
            ? emergencyIncident.lifeThreatening
              ? `\n\nACTIVE DANGER WHILE REPORTING: Keep the Reporting guided flow open. If anyone is in immediate danger, give one short safety instruction, direct them to Police 999 or emergency 112, and include ::emergency{type=${emergencyIncident.marker}}. Do not call find_facilities only because the user mentioned police or a hospital. Then continue the report with one question.`
              : ""
            : emergencyPromptBlock(emergencyIncident, Boolean(sharedCoords)).trim()
          : "";
        // Booking intent must be resolved before intentBlock (used below).
        // Follow-ups after the opener ("jinja main hospital", "tomorrow morning checkup")
        // are booking too — even without the words "book" / "appointment".
        const bookingAsk =
          safety.level !== "emergency" && (isAppointmentBookingAsk(intakeText) || bookingFollowUp);
        const wantsBooking = isBrowserAgentConfigured() && bookingAsk;
        const bookingReadyToRun =
          wantsBooking &&
          !emailCardMode &&
          bookingFollowUp &&
          (Boolean(bookingResume) || (bookingSlots !== null && !nextBookingQuestion(bookingSlots, bookingProfile)));
        const bookingBlock = bookingAsk
          ? wantsBooking
            ? `\n\nAPPOINTMENT BOOKING REQUEST: The user wants to book / schedule a medical appointment — do NOT call find_facilities, do NOT open SOS / ::emergency, and do NOT dump a clinic list unless they also asked for nearest/nearby places. Collect any missing details in ONE short question (hospital/clinic name, preferred time, reason for visit). When you have hospital_name + preferred_time + reason_for_visit, call book_hospital_appointment. If they ask to book by email and you have a clinic email from a prior phone_booking result or the user, call send_incident_email with incidentType=general, a clear appointment-request subject, and the triageSummary describing the visit time/reason — then confirm the email was queued only if success=true. After book_hospital_appointment: ONLY say the appointment was booked if booked=true / success=true. If status is phone_booking, online booking was unavailable for that clinic — never claim it was booked, and do NOT leave the person at a dead end. Think like a resourceful human assistant: (1) use web_search to find that clinic's own appointment/booking page and phone number, and share what you find; (2) then call find_facilities for the same kind of care nearby and offer 2–3 alternative clinics they could book or call instead, with each phone number and how far away it is (the do-not-call-find_facilities rule above applies to the booking attempt itself — after a phone_booking result, finding nearby alternatives is exactly right); (3) still offer to email the original clinic if you have its email. Present the options clearly and let them choose. Never invent a confirmation number, a phone number, or an email you did not get from a tool or a search result. End with ::suggest[…] when you still need a choice.`
            : `\n\nAPPOINTMENT BOOKING REQUEST: The user asked to book an appointment, but the booking agent is not configured on this deployment. Do not pretend you booked anything. Tell them booking is temporarily unavailable, offer to list nearby clinics with find_facilities if they want, and remind Uganda emergency numbers if urgent (Ambulance 911, Toll-free 112, Police 999).`
          : "";
        const emailDraftBlock = emailCardMode
          ? `\n\nEMAIL DRAFT REQUEST (user's Gmail connected: ${gmailConnected ? "yes" : "no"}): The user asked you to write an email. Call draft_email exactly once — it shows them an editable card with To, Subject, Body and a "Send from my Gmail" button. Do NOT write the email in chat text and do NOT call any other tool. Write a finished email the user could send as it is. NEVER use square brackets or template placeholders such as [Patient Name], [Symptoms], [Location], [Callback Number] or [Your Name] anywhere in the subject or body. Use ONLY these known facts about the sender, and only where they help:\n${emailFactsBlock(emailContext)}\nIf a detail is not listed above, leave it out of the sentence or word it naturally (for example "I would like to ask about appointment availability") — never invent a name, symptom, place, date, time or phone number. Sign with the sender's name only if it is listed. Keep the subject short and specific (under 60 characters, for example "Appointment request – <sender name>"). Set to ONLY to an email address the user typed in their own messages; otherwise null — Allma then searches the web automatically for the place's published email address and fills it in when one is found. Never invent or guess an address yourself. Set recipient_name to the hospital or person if named. You never send anything; the user taps Send themselves. For a life-threatening emergency tell them to call 999 / 112 / 911 themselves — never dial for them.`
          : isHospitalEmailDraftAsk(intakeText)
            ? `\n\nHOSPITAL EMAIL DRAFT REQUEST: The user is not signed in, so you cannot show the send card. Write the draft (To, Subject, body with [placeholders]) in this reply, never invent an email address, and tell them to sign in and connect Gmail in Profile to send it from their own address.`
            : "";

        // ================================================================
        // TURN ROUTING — one priority order, decided once per turn.
        // Every prompt block and tool filter below reads from this route,
        // so the model can never be told to do two jobs at once (the
        // Mulago bug was web search + facility search on one turn).
        // First match wins:
        //   1. emergency — SOS / emergency incident / live SOS room.
        //      Safety answers first; no search, booking or email card.
        //   2. web-search — an explicit "search google / search the web"
        //      ask. No facility tool is available that turn, the
        //      location block does not load, and the empty-reply fallback
        //      never answers with a location prompt.
        //   3. booking — an appointment booking ask. Goes to the booking
        //      agent; never falls through to nearby help (unless the user
        //      also asked for nearest/nearby places — see directHelpBlock).
        //   4. email — the email draft card is open, or the user is
        //      writing an email. Only draft/send email that turn.
        //   5. nearby-help — nearest hospital/police/clinic, or an
        //      injury. Calls find_facilities once.
        //   6. guided-flow — an active Reporting / Missing person /
        //      Lost & found / Safety check flow keeps its step. A named
        //      intent also beats a NON-explicit web-search ask (an explicit
        //      "Search Google" still wins — see level 2). The old code fired
        //      both the web search and the flow opener on that turn, which
        //      contradicted itself; the flow wins now.
        //   7. general — everything else. A non-explicit web-search ask
        //      (e.g. "weather in Kampala") still searches here when
        //      nothing else claims the turn.
        // ================================================================
        const isEmergencyTurn =
          safety.level === "emergency" || Boolean(emergencyIncident) || sharedSosActive;
        const turnRoute: "emergency" | "web-search" | "booking" | "email" | "nearby-help" | "guided-flow" | "general" =
          isEmergencyTurn
            ? "emergency"
            : explicitWebSearch &&
                wantsWebSearch(intakeText) &&
                !isConversationQuestion &&
                !bookingAsk &&
                !emailCardMode &&
                !emailIntakeActive &&
                !isReporting &&
                !flowState.flowLabel
              ? "web-search"
              : bookingAsk
                ? "booking"
                : emailCardMode
                  ? "email"
                  : requireNearbyHelp
                    ? "nearby-help"
                    : flowState.flowLabel || intent || isReporting
                      ? "guided-flow"
                      : "general";
        // A web search runs on the web-search route, and on the general route
        // when the message wants live information and nothing else claimed
        // the turn. This is exactly the old guard list (no emergency, no
        // booking, no email card, no reporting, no active flow, no nearby
        // help unless the search was explicit) — now read off the route.
        const webSearchTurn =
          !isConversationQuestion &&
          wantsWebSearch(intakeText) &&
          !emailIntakeActive &&
          (turnRoute === "web-search" || turnRoute === "general");
        const webSearchReady = webSearchTurn && isWebSearchConfigured();
        const webSearchQuery = webSearchTurn ? buildSearchQuery(intakeText) : "";
        // A bare "search on google" ask names no topic: search for the thing
        // the conversation is about (the clinic just discussed) instead of
        // searching for the words "can you search on google".
        const bareSearchAsk =
          webSearchTurn &&
          /^(?:can you\s+|could you\s+|please\s+)?(?:search|google)(?:\s+(?:on\s+)?(?:google|the\s+web|the\s+internet|online))?$/i.test(
            webSearchQuery.replace(/[?!.]+$/, "").trim(),
          );
        const effectiveSearchQuery =
          bareSearchAsk && bookingSlots?.clinic ? bookingSlots.clinic : webSearchQuery;
        const webSearchBlock = webSearchReady
          ? `\n\nLIVE WEB SEARCH THIS TURN: Call web_search once with the query below, then answer from the results it returns. Write 2-4 short conversational sentences in your own words, lead with the answer, and name the source naturally (for example "According to the Ministry of Health..."). Say plainly when sources disagree or the results are thin. Never invent facts, numbers, times or phone numbers that are not in the results. Do not print URLs, markdown links or a list of sources: clickable source chips are shown under your message automatically. If the topic touches someone's safety right now, add one line pointing to Police 999 / Ambulance 112 and offer to open the SOS.${explicitWebSearch ? " Do NOT call find_facilities or search_safety_resources on this turn — the user asked for a web search, not nearby places — and do not show place cards. Answer only from the web search results." : ""} Query: "${effectiveSearchQuery.replace(/"/g, "'")}"`
          : webSearchTurn
            ? `\n\nLIVE SEARCH IS UNAVAILABLE RIGHT NOW: Do not call any search tool and do not pretend you looked something up. Say in one short sentence that live web search is not available at the moment, then give what you reliably know and tell them to confirm anything time-sensitive (hours, prices, advisories) with the official source or by phone.`
            : "";
        const intentBlock = webSearchBlock + emailDraftBlock + bookingBlock + directHelpBlock + (intent && continueGuidedFlow
          ? `\n\nTHE USER NAMED AN INTENT: ${intent.flow}. ${
              flowState.flowLabel
                ? `The flow is already running — ask the NEXT step, with a ::flow{type=${flowState.flowLabel}, step=${flowState.step + 1}, total=${Math.max(flowState.totalSteps, flowState.step + 1)}, title="…"} first line and a ::suggest[…] last line.`
                : `Open the "${intent.flow}" flow in THIS reply: first line ::flow{type=${intent.flow}, step=1, total=4, title="…"}, then this opening question: ${intent.opener} and end with a ::suggest[…] line carrying exactly those options.`
            } Do NOT ask this as plain prose without a ::suggest line, do NOT greet or introduce yourself, and stay strictly on this subject: never offer unrelated actions (emergency numbers, find help nearby, generate report) while this flow is running.`
          : intent && !flowState.flowLabel && !emergencyIncident && !requireNearbyHelp && !bookingAsk
            ? `\n\nTHE USER NAMED AN INTENT: ${intent.flow}. Open the "${intent.flow}" flow in THIS reply: first line ::flow{type=${intent.flow}, step=1, total=4, title="…"}, then this opening question: ${intent.opener} and end with a ::suggest[…] line carrying exactly those options. Do NOT ask this as plain prose without a ::suggest line, do NOT greet or introduce yourself, and stay strictly on this subject: never offer unrelated actions (emergency numbers, find help nearby, generate report) while this flow is running.`
          : "");

        // ---- The one tool the model MUST call this turn (if any). Same
        // priority as the turn route above, in one named place — the forced
        // tool and the prompt blocks can no longer disagree. Order:
        // email card → booking ready → explicit web search →
        // nearby help → general web search. An explicit web search forces
        // web_search BEFORE the nearby-help branch: a hospital query sets
        // requireNearbyHelp, so the old order forced find_facilities — but the
        // facility tools are removed on a search turn, and forcing a tool
        // that does not exist returns nothing (the 05:32 Mulago failure,
        // fixed on main as dda2551). Only a genuine nearby-help ask (no
        // explicit web search) forces find_facilities. Invariant: a forced
        // tool must always be in the available set (see selectTools) —
        // never force a removed tool.
        const forcedToolName:
          | "draft_email"
          | "book_hospital_appointment"
          | "web_search"
          | "find_facilities"
          | null =
          emailCardMode
            ? "draft_email"
            : bookingReadyToRun
              ? "book_hospital_appointment"
              : explicitWebSearch && webSearchReady
                ? "web_search"
                : requireNearbyHelp
                  ? "find_facilities"
                  : webSearchReady
                    ? "web_search"
                    : null;


        // ---- Anti-repeat guard: the model must not restate its previous message.
        const lastAssistant = [...uiMessages].reverse().find((m) => m.role === "assistant");
        const lastAssistantText = lastAssistant ? textOf(lastAssistant).slice(0, 400) : "";
        const repeatBlock = lastAssistantText
          ? `\n\nYOUR PREVIOUS MESSAGE IN THIS CONVERSATION WAS: "${lastAssistantText}". Never repeat it or re-introduce yourself. Move the conversation forward instead.`
          : "";

        const modelMessages = await convertToModelMessages(modelFacingMessages(uiMessages));

        // Keep the active topic sticky so first-aid / reporting do not jump mid-thread.
        const priorUserTexts = uiMessages
          .filter((message) => message.role === "user")
          .slice(-4)
          .map((message) => textOf(message));
        const sosPersonActive = sharedSosActive
          ? personActiveFromHistory(userHistoryTexts, sosRoomSnapshot?.personName)
          : null;
        const topicSticky = sharedSosActive
          ? `\n\nTOPIC LOCK: SOS is active (${sosEmergencyType || "emergency"}) for ${sosRoomSnapshot?.personName || "the person in need"}.${sosSituationCue ? ` What they reported in chat: "${sosSituationCue}".` : ""}${sosAskerName ? ` You are speaking to ${sosAskerName} — use their first name.` : ""}${sosPersonActive === true ? " The person in need has been active in this chat." : sosPersonActive === false ? " No fresh message from the person in need just now." : ""} Speak like a calm human emergency dispatcher. Fulfill whatever they ask for THIS emergency. For "what happened / what's wrong / brief me": 2–3 natural sentences (condition + location + whether they are active in chat) then ONE next action. NEVER print "What we know from this chat:", NEVER list "In this chat now:", NEVER dump menus or unsolicited clinics. If they ask for nearest police/hospital, search those places. No Case Timeline, crime-report wizards, lost & found, greetings, or product menus.`
          : flowState.flowLabel === "Reporting" ||
              flowState.flowLabel === "Missing person" ||
              flowState.flowLabel === "Lost & found"
            ? `\n\nTOPIC LOCK: Stay on the "${flowState.flowLabel}" process until the user clearly changes subject. Ask the next missing detail. Do not open Case Timeline, first-aid cards, or unrelated tools.`
            : priorUserTexts.some((text) =>
                  /\b(first[- ]?aid|bleed|blood|cut|burn|unconscious|wound|injury|hurt)\b/i.test(text),
                ) && !isReporting
              ? `\n\nTOPIC LOCK: The user is seeking first-aid / medical guidance. Continue that subject with clear steps and one follow-up question. Do not open Case Timeline, crime-report flows, or unrelated cards unless they ask.`
              : "";

        // ---- Conversation-topic memory (Allma, 05:31 EAT): keep the agent on
        // topic across turns. The model already receives the history, but the
        // large instruction set buries it, so it drifts and re-asks facts the
        // user already gave. Each turn we restate, in one short block: what
        // the user is asking about now, what they already said earlier in
        // this thread, and the facts already known (place, area) — so it
        // never re-asks for them. This is per-conversation memory, built on
        // the cross-conversation ALLMA_MEMORY_BLOCK (ai_user_memory), not a
        // replacement for it. It yields whenever a TOPIC LOCK already covers
        // the topic (live SOS, a report flow, first-aid) and on booking /
        // email turns, which carry their own slot memory.
        const topicEarlier = priorUserTexts
          .slice(0, -1)
          .map((t) => t.trim())
          .filter((t) => t.length >= 4 && t !== askText.trim())
          .slice(-2);
        const topicKnown: string[] = [];
        if (directService) topicKnown.push(`place: ${directService}`);
        const topicLastArea = [...uiMessages]
          .reverse()
          .flatMap((m) => m.parts as Array<{ type: string; output?: { resolved_area?: unknown } }>)
          .find(
            (part) =>
              (part.type === "tool-find_facilities" || part.type === "tool-search_safety_resources") &&
              typeof part.output?.resolved_area === "string" &&
              part.output.resolved_area.trim(),
          )?.output?.resolved_area;
        if (typeof topicLastArea === "string" && topicLastArea.trim()) {
          topicKnown.push(`area: ${topicLastArea.trim()}`);
        }
        const topicMemoryBlock =
          topicSticky || turnRoute === "emergency" || turnRoute === "booking" || turnRoute === "email"
            ? ""
            : !topicEarlier.length && !topicKnown.length && askText.trim().length < 6
              ? ""
              : [
                  `\n\nCURRENT TOPIC — stay on this conversation, do not drift:`,
                  `The user is asking about: "${askText.trim().slice(0, 160)}".`,
                  ...(topicEarlier.length
                    ? [
                        `Earlier in this conversation they said: ${topicEarlier.map((t) => `"${t.slice(0, 120)}"`).join("; ")}.`,
                      ]
                    : []),
                  ...(topicKnown.length
                    ? [`Already known — do not re-ask for these: ${topicKnown.join("; ")}.`]
                    : []),
                  `Answer the latest question in this context. If the user changes subject, follow the new subject and drop the old topic.`,
                ].join("\n");

        // ---- Working memory (orchestrator): the verified state of THIS
        // thread, computed here from the canonical history — never from the
        // model. It lists the task still in progress and every consequential
        // action already completed, with its tool-verified outcome, so the
        // model cannot redo a finished action or claim a failed one worked.
        const completedActions: string[] = [];
        for (const message of uiMessages) {
          if (message.role !== "assistant") continue;
          for (const part of message.parts as Array<{
            type: string;
            output?: Record<string, unknown>;
          }>) {
            const out = part.output ?? {};
            if (part.type === "tool-book_hospital_appointment") {
              completedActions.push(
                out.booked === true
                  ? "Appointment booking: BOOKED (tool-verified). Do not book it again."
                  : "Appointment booking: attempted, NOT booked (a phone fallback was given). Do not claim it was booked.",
              );
            } else if (part.type === "tool-send_incident_email") {
              completedActions.push(
                out.success === true
                  ? `Email: SENT${typeof out.to === "string" ? ` to ${out.to}` : ""} (tool-verified). Do not send it again.`
                  : "Email: a send attempt FAILED. Do not claim any email was sent.",
              );
            } else if (part.type === "tool-draft_email") {
              completedActions.push(
                "Email: a draft was created (not sent). Do not create the same draft again.",
              );
            } else if (part.type === "tool-create_report") {
              completedActions.push("Report: already filed in this conversation. Do not file it again.");
            }
          }
        }
        const workingMemoryLines: string[] = [];
        if (sharedSosActive) {
          workingMemoryLines.push(
            "Task in progress: an SOS is ACTIVE in this conversation — coordinate this emergency.",
          );
        } else if (flowState.flowLabel) {
          workingMemoryLines.push(
            `Task in progress: the "${flowState.flowLabel}" flow, at step ${flowState.step} of ${flowState.totalSteps || "?"} — continue from there, never restart it.`,
          );
        }
        for (const line of [...new Set(completedActions)].slice(-6)) workingMemoryLines.push(line);
        const workingMemoryBlock = workingMemoryLines.length
          ? `\n\nWORKING MEMORY — VERIFIED STATE (computed from this conversation's records; trust it over guessing):\n${workingMemoryLines.map((line) => `- ${line}`).join("\n")}`
          : "";

        // ---- Prompt budget: send the compact core always, topic detail only when
        // that topic is actually live. A one-word "hi" no longer pays for the
        // whole 36 KB instruction set.
        const activeFlow = flowState.flowLabel ?? intent?.flow ?? null;
        const isFirstTurn = !uiMessages.some((m) => m.role === "assistant");
        // Full mode used to start at message 5 of any chat (length > 4).
        // That handed the model the full tool set on plain conversation
        // turns, where it fired unrelated tools and intermittently returned
        // empty replies (served as the generic menu). Full mode now follows
        // the work, not the chat length: an active guided flow. Intent-gated
        // tools (booking, email, dispatch, alerts, search) join the light
        // set on their own cues at any length.
        const fullMode = Boolean(activeFlow);
        const isReportFlow = ["Reporting", "Missing person", "Lost & found"].includes(activeFlow ?? "");
        const hasReportContext = shouldLoadReportingPrompt({
          isReportFlow,
          isReporting,
          intakeText,
        });
        const needsLocation =
          activeFlow === "Find help" ||
          requireNearbyHelp ||
          Boolean(sharedCoords) ||
          /location|near me|nearest|police station|hospital|fire station|ambulance|area|landmark/i.test(
            intakeText,
          );
        const promptBlocks = [
          `FIRST \u2014 READ THE CHAT HISTORY BEFORE YOU ANSWER OR ACT:
- The messages in this conversation are ONE continuing chat. Read ALL of them before you reply or do any task.
- Continue from exactly where the conversation stopped. Never start over, never repeat your greeting or introduction, and never ask again for anything the user already told you in this chat.
- Short replies ("yes", "ok", "tomorrow", a name, a place, a number) are answers continuing the current topic or task \u2014 use the history to know what they refer to, and carry on.
- If a task is already underway (a booking, a report, finding help, an email), pick it up where it stopped and move it forward. Do not restart it from the first step.
- Only treat a message as a new topic when the user clearly changes the subject.`,
          ALLMA_CORE_PROMPT,
          ALLMA_CONTINUITY_BLOCK,
          ALLMA_ORCHESTRATOR_BLOCK,
        ];
        if (
          isFirstTurn &&
          !sharedSosActive &&
          !intent &&
          !emergencyIncident &&
          !directService
        ) {
          promptBlocks.push(ALLMA_ONBOARDING_BLOCK);
        }
        if (hasReportContext && !sharedSosActive) promptBlocks.push(ALLMA_REPORTING_BLOCK);
        // Situation playbooks: loaded whenever a real safety situation is live.
        const needsProcedures =
          (Boolean(activeFlow) && activeFlow !== "Find help") ||
          hasNonFindHelpIntent ||
          Boolean(emergencyKind) ||
          /steal|stole|stolen|thief|theft|snatch|rob|assault|beat|attack|hurt|injur|missing|lost|found|violence|abuse|rape|defile|threaten|accident|crash|knock(ed)? (me|him|her)|fire|burn|smoke|bleed|unconscious|not breathing|choking|stroke|snake bite|burn|fraud|scam|conned|mobile money|momo|suspicious|kidnap|abduct/i.test(
            intakeText,
          );
        if (needsProcedures) promptBlocks.push(ALLMA_PROCEDURES_BLOCK);
        if (emergencyBlock) promptBlocks.push(emergencyBlock);
        promptBlocks.push(priorityPromptBlock(safety.level) + factsPromptBlock(facts));
        // Never load the nearby-help location block on a web-search turn: it
        // tells the model to "call find_facilities once", but the facility
        // tools are removed on a search turn — the model would be told to
        // call a tool that does not exist and return nothing (the 05:26
        // Mulago failure). Covers the explicit web-search route and any
        // general-route search turn.
        if (needsLocation && !webSearchTurn) promptBlocks.push(ALLMA_LOCATION_BLOCK);
        if (
          memoryBlock ||
          /\b(remember|earlier|previous conversation|last time|my report|my reports|draft)\b/i.test(intakeText)
        ) promptBlocks.push(ALLMA_MEMORY_BLOCK);
        const systemPrompt = promptBlocks.join("\n\n");
        mark("prompt");

        // ---- Tool budget: greetings and general chat only need the light set.
        // Filing tools stay locked until the report flow has real answers, so the
        // model cannot skip straight to an empty report_summary card.
        // list_alerts is opt-in only when the user asks about alerts — otherwise
        // the model was dumping empty "NEARBY HELP · No active alerts" cards.
        const wantsAlerts = /\balerts?\b|community (news|warning)|safety alert/i.test(intakeText);
        const wantsDispatch =
          /\b(call|dial|contact)\b.{0,40}\b(999|112|911|police|ambulance|fire)\b|\b(prepare|open).{0,20}(dispatch|emergency call)\b|\bemergency (call|dispatch|hotline)\b/i.test(
            intakeText,
          );
        const wantsEmail =
          emailCardMode ||
          isBookingEmailAsk(intakeText) ||
          /\b(write|draft|compose|send)\b.{0,30}\be-?mail\b/i.test(intakeText) ||
          /\b(email|e-mail|send).{0,40}\b(incident|handoff|report|summary|clinic|hospital|doctor|appointment)\b|\bsend_incident_email\b/i.test(
            intakeText,
          );
        const LIGHT_TOOL_NAMES = new Set([
          "find_facilities",
          "search_safety_resources",
          ...(wantsAlerts ? (["list_alerts"] as const) : []),
          ...(webSearchReady ? (["web_search"] as const) : []),
          ...(wantsBooking ? (["book_hospital_appointment"] as const) : []),
          ...(wantsDispatch || sharedSosActive ? (["prepare_emergency_dispatch"] as const) : []),
          ...(wantsEmail || sharedSosActive ? (["send_incident_email", "draft_email"] as const) : []),
        ]);
        const filingAllowed = canUseFilingTools({
          flowLabel: flowState.flowLabel,
          step: flowState.step,
          askedTitles: flowState.askedTitles,
        });
        const caseTimelineAllowed = canUseCaseTimelineTool({
          flowLabel: flowState.flowLabel,
          step: flowState.step,
          intakeText,
        });
        // ---- Tool budget: which tools the model may call this turn.
        // This mirrors the turn route above — the prompt blocks and the
        // tool set must agree, or the model is told to call a tool that
        // does not exist (the 05:26 Mulago failure). Overlays that are not
        // routes (emergency-numbers asks, live SOS, filing locks) keep
        // their own filters below and are marked as such.
        const selectTools = <T extends Record<string, unknown>>(all: T): T => {
          let entries = Object.entries(all);
          if (!fullMode) {
            entries = entries.filter(([name]) => LIGHT_TOOL_NAMES.has(name));
          } else if (!wantsAlerts) {
            entries = entries.filter(([name]) => name !== "list_alerts");
          }
          if (!filingAllowed) {
            entries = entries.filter(([name]) => !isFilingToolName(name));
          }
          if (!caseTimelineAllowed) {
            entries = entries.filter(([name]) => name !== "case_timeline");
          }
          // Emergency-number asks must never trigger facility/alert tools.
          if (isEmergencyNumbersAsk(intakeText)) {
            entries = entries.filter(
              ([name]) =>
                name !== "find_facilities" &&
                name !== "search_safety_resources" &&
                name !== "list_alerts",
            );
          }
          // Live SOS situation turns: keep the model off clinic search unless asked.
          if (sharedSosActive && !requireNearbyHelp) {
            entries = entries.filter(
              ([name]) =>
                name !== "find_facilities" &&
                name !== "search_safety_resources" &&
                name !== "list_alerts",
            );
          }
          // Health questions get advice first. Without an explicit place request the small model
          // otherwise fires a facility search, stops after the tool, and writes no advice at all.
          if (!requireNearbyHelp && intent?.flow !== "Find help" && !flowState.flowLabel && !sharedSosActive) {
            entries = entries.filter(
              ([name]) => name !== "find_facilities" && name !== "search_safety_resources",
            );
          }
          // Web-search route (d892ce4): an explicit web-search request must
          // not surface place cards. Take the facility tools away entirely
          // on that turn, so the agent can only answer from the web search
          // results. Do not remove this filter — the prompt alone was not
          // enough (the model still chose the place card).
          if (explicitWebSearch) {
            entries = entries.filter(
              ([name]) => name !== "find_facilities" && name !== "search_safety_resources",
            );
          }
          if (!wantsDispatch && !sharedSosActive) {
            entries = entries.filter(([name]) => name !== "prepare_emergency_dispatch");
          }
          if (!wantsEmail && !sharedSosActive && !fullMode) {
            entries = entries.filter(([name]) => name !== "send_incident_email" && name !== "draft_email");
          }
          if (!isBrowserAgentConfigured() || (!wantsBooking && !fullMode)) {
            entries = entries.filter(([name]) => name !== "book_hospital_appointment");
          }
          if (!webSearchReady) {
            entries = entries.filter(([name]) => name !== "web_search");
          }
          // recall_history searches EARLIER conversations only. Offered on an
          // ordinary in-chat question, the model calls it for facts already in
          // this conversation, gets nothing new, and can end the turn with no
          // reply at all (the empty turn is then filled by the generic menu).
          // Offer it only when the user actually asks about an earlier
          // conversation; in-chat facts are answered from the history itself.
          if (
            !/\b(last (time|week|month|year)|previous|earlier|what did i|do you remember|remember when|last report|history)\b/i.test(
              intakeText,
            )
          ) {
            entries = entries.filter(([name]) => name !== "recall_history");
          }
          // remember (long-term memory writes) is offered only when the user
          // actually asks to save something. Offered on every full-mode turn,
          // the model spends whole turns re-saving facts from this chat —
          // sometimes ending with no text reply at all (menu fallback).
          // In-chat facts live in the history and the working-memory block;
          // they do not need a memory write to be used.
          if (!/\bremember\b|\bsave (this|that|it|my)\b|\bnote (that|this|it)\b|don'?t forget/i.test(intakeText)) {
            entries = entries.filter(([name]) => name !== "remember");
          }
          // Draft and report-lookup tools belong to reporting flows. Offered
          // on ordinary conversation turns, the model fires them at random —
          // a simple correction became save_draft / get_draft / match_reports
          // calls, leaking tool errors into replies and ending turns with no
          // answer. Keep them for report contexts only: a guided flow is
          // active, the user is reporting, or they ask about their reports,
          // a draft, resuming, or lost & found matches.
          const reportContext =
            Boolean(flowState.flowLabel) ||
            isReporting ||
            /\b(report|draft|resume|my reports|status of|match|matches|lost|found)\b/i.test(intakeText);
          if (!reportContext) {
            entries = entries.filter(
              ([name]) =>
                name !== "save_draft" &&
                name !== "get_draft" &&
                name !== "my_reports" &&
                name !== "match_reports",
            );
          }
          return Object.fromEntries(entries) as T;
        };

        const emailDraftAsk = !sharedSosActive && isHospitalEmailDraftAsk(intakeText);
        let nearestHospitalForEmail: EmailHospitalTarget | null = null;
        const emailDraftContext = () =>
          emailDraftAsk
            ? { hospital: nearestHospitalForEmail, area: nearestHospitalForEmail?.district ?? null }
            : null;

        const bookingFallbackContext = () =>
          lastAssistantFullText ? { lastAssistantText: lastAssistantFullText } : null;

        const sosFallbackContext = sharedSosActive
          ? {
              personName: sosRoomSnapshot?.personName,
              emergencyType: sosRoomSnapshot?.emergencyType ?? sosEmergencyType,
              area: sosRoomSnapshot?.area,
              locationShared: sosRoomSnapshot?.locationShared,
              situationCue: sosSituationCue,
              participants: sosRoomSnapshot?.participants,
              askerName: sosAskerName,
              personActiveInChat: sosPersonActive,
            }
          : null;

        // `openai/*` ids are served on the gateway Responses API; everything
        // else stays on the chat-completions provider.
        const resolveModel = (modelId: string) =>
          modelId === CF_CHAT_MODEL && cfModel
            ? cfModel
            : modelId.startsWith("openai/")
              ? responsesGateway.responses(modelId)
              : gateway(modelId);

        const providerOptionsFor = (modelId: string) => {
          if (modelId.startsWith("openai/")) {
            return {
              providerOptions: {
                openai: {
                  forceReasoning: false,
                  reasoningEffort: "minimal" as const,
                  reasoningSummary: "auto" as const,
                  store: false,
                  include: ["reasoning.encrypted_content"],
                },
              },
            };
          }
          return {};
        };

        type ProgressStep = "understanding" | "finding" | "phones" | "writing" | "booking";
        let progressSink: ((step: ProgressStep) => void) | undefined;
        const reportProgress = (step: ProgressStep) => {
          progressSink?.(step);
        };
        type BookingProgressPayload = {
          status: string;
          summary: string;
          steps: Array<{ label: string; screenshot_url?: string | null; status?: string }>;
          screenshots: string[];
          screenshot_url?: string | null;
          hospital?: string;
        };
        let reportBookingProgress: ((update: BookingProgressPayload) => void) | undefined;
        const emitBookingUpdate = (update: BookingProgressPayload) => {
          reportBookingProgress?.({
            ...update,
            summary: humanizeBookingStep(update.summary),
            steps: humanizeBookingSteps(update.steps ?? []),
          });
        };
        let facilityCardsRendered = false;
        let webSearchOutput: WebSearchToolOutput | null = null;
        const facilityToolOutput = <T extends { facilities?: unknown }>(output: T) => {
          if (Array.isArray(output.facilities)) facilityCardsRendered = true;
          return output;
        };

        const buildStream = (modelId: string) => streamText({
          model: resolveModel(modelId),
          maxRetries: 0,
          maxOutputTokens: emergencyIncident || requireNearbyHelp ? 700 : 512,
          abortSignal: request.signal,
          system: `${systemPrompt}\n\n${
            sharedSosActive && isSosSituationQuestion(intakeText) && !requireNearbyHelp
              ? `SOS REPLY RULE: Situation brief for a responder. Sound like a calm human dispatcher${sosAskerName ? ` speaking to ${sosAskerName.split(/\s+/)[0]}` : ""}. Example shape: "${sosAskerName ? sosAskerName.split(/\s+/)[0] + ", " : ""}${ (sosRoomSnapshot?.personName || "Allan").split(/\s+/)[0]} needs help — they reported ${sosSituationCue || "the emergency described in chat"}. ${sosRoomSnapshot?.locationShared ? "Their live GPS pin is updating on the map." : "We're still waiting for a precise location pin."} ${sosPersonActive === true ? "They've been messaging here." : "Check in with them in this chat."} Are you close enough to reach them, or should someone call Police 999 while I stay with them?" Use 2–3 natural sentences + one next action. NEVER print "What we know from this chat:", NEVER roster "In this chat now:", NEVER dump menus or clinics.`
              : sharedSosActive && !requireNearbyHelp
              ? "SOS REPLY RULE: Answer the latest human message about THIS emergency in plain words like a real coordinator and do what they asked. Do not force nearby-clinic cards unless they asked for places. Do not give the product welcome menu."
              : sharedSosActive && requireNearbyHelp
                ? "SOS REPLY RULE: They asked for nearby help. Call search_safety_resources or find_facilities for the requested types (police / hospital / pharmacy / clinic / etc.), show the places, and stay on THIS emergency. Do not give the product welcome menu."
                : PHYSICAL_SYMPTOM_FIRST_AID_RULE
          }\n\n${ALLMA_MARKER_CONTRACT}${sharedEmergencyBlock}${sosAgentBlock}${agentTakeoverBlock}\n\nThe user is ${
            userId ? "signed in, so reports can be filed." : "NOT signed in. You can still help and give guidance, but if they want a report filed, tell them to sign in first so their report is saved to their account."
          }${
            sharedSosActive
              ? threadIsOwner
                ? " This sender is the conversation owner during an active SOS."
                : " This sender is an authorized Safety Network responder in the shared SOS conversation — brief them on the emergency when they ask."
              : ""
          }${memoryBlock}${flowBlock}${coordBlock}${intentBlock}${repeatBlock}${topicMemoryBlock}${workingMemoryBlock}${topicSticky}\n\nRESPONSE RULES: Always write a clear user-facing text reply in this turn. Never return an empty message. Never call case_timeline unless the user is mid-report and needs progress milestones. Never invent unrelated Case Timeline / Done cards. Ask one clarifying question when details are missing instead of guessing.\n\nTURN BUDGET: exactly one reply per turn. Write your one message with its inline markers, then stop and wait for the user. Never continue on your own with extra explanations, tours, or a second question in the same turn.`,


          messages: modelMessages,
          // The forced tool is decided once above (forcedToolName, next to
          // the turn route) — same priority, one place. Injury/emergency
          // turns always search nearby help. Keep a second step so first-aid
          // text can follow the forced facility tool call.
          ...(forcedToolName
            ? { toolChoice: { type: "tool" as const, toolName: forcedToolName } }
            : {}),
          stopWhen: emailCardMode || bookingReadyToRun
            ? [stepCountIs(1)]
            : webSearchReady || (requireNearbyHelp && emergencyIncident)
              ? // 2 steps: the forced search plus one model step. If the
                // model spends that step searching again instead of writing,
                // the guard composes the answer from the (junk-filtered)
                // search results rather than leaving the reply empty.
                [stepCountIs(2)]
              : // 3 steps, not 2: if the model spends two steps on tools
                // (e.g. remember + recall), a third step remains for the
                // text answer — with 2, tool-only turns ended empty and the
                // empty-reply guard served the generic welcome menu.
                [stepCountIs(3), () => facilityCardsRendered],
          ...providerOptionsFor(modelId),
          onChunk: ({ chunk }) => {
            if (chunk.type === "text-delta" || chunk.type === "text-start") {
              reportProgress("writing");
            }
          },




          tools: selectTools({


            recommend_actions: tool({
              description:
                "Show a card of recommended next actions the user can tap. Use after detecting a case type to suggest practical steps (e.g. Block SIM, Call Police, Track IMEI).",
              inputSchema: z.object({
                title: z.string().describe("Title of the recommendations card"),
                actions: z.array(
                  z.object({
                    label: z.string().describe("Short action label"),
                    subtitle: z.string().describe("One-line explanation of the action"),
                    icon: z
                      .enum([
                        "phone",
                        "upload",
                        "location",
                        "block",
                        "report",
                        "search",
                        "ambulance",
                        "police",
                        "money",
                        "shield",
                        "sim",
                      ])
                      .optional()
                      .describe("Optional icon key for the action"),
                  }),
                ),
              }),
              execute: async (input) => ({ ok: true, ...input }),
            }),
            report_summary: tool({
              description:
                "Show a review card with all collected report details before filing. Use this AFTER collecting all details and BEFORE calling create_report. The user can confirm or ask to edit. Once confirmed, call create_report with the same fields. Never call this on the first turn of a report — open the ::flow and ask questions first.",
              inputSchema: z.object({
                report_type: z.enum([
                  "crime",
                  "emergency",
                  "missing_person",
                  "lost_item",
                  "found_item",
                  "other",
                ]),
                category: z.string().describe("Specific category"),
                title: z.string().describe("Short headline"),
                summary: z.string().describe("Two-sentence summary"),
                narrative: z.string().describe("Full narrative"),
                occurred_at_text: z.string().nullable(),
                location_text: z.string().nullable(),
                risk_level: z.enum(["low", "medium", "high", "critical"]),
                is_anonymous: z.boolean(),
                contact_name: z.string().nullable(),
                contact_phone: z.string().nullable(),
                extra_details_json: z.string().nullable(),
              }),
              execute: async (input) => {
                if (!String(input.title ?? "").trim() || !String(input.summary ?? "").trim()) {
                  return {
                    ok: false,
                    error:
                      "Report summary rejected: title and summary are required. Keep asking guided ::flow questions until details are collected.",
                  };
                }
                return { ok: true, ...input };
              },
            }),
            create_report: tool({
              description:
                "File a structured incident report after the user confirms. Use for crime, emergency, missing person, lost item or found item reports.",
              inputSchema: z.object({
                report_type: z.enum([
                  "crime",
                  "emergency",
                  "missing_person",
                  "lost_item",
                  "found_item",
                  "other",
                ]),
                category: z
                  .string()
                  .describe("Specific category, e.g. theft, robbery, fire, phone, national ID"),
                title: z.string().describe("Short headline for the report"),
                summary: z.string().describe("Two-sentence professional summary"),
                narrative: z
                  .string()
                  .describe("Full structured report narrative written in clear professional English"),
                occurred_at_text: z
                  .string()
                  .nullable()
                  .describe("When it happened, in the user's own words"),
                location_text: z.string().nullable(),
                risk_level: z.enum(["low", "medium", "high", "critical"]),
                is_anonymous: z.boolean(),
                contact_name: z.string().nullable(),
                contact_phone: z.string().nullable(),
                extra_details_json: z
                  .string()
                  .nullable()
                  .describe(
                    "Optional JSON object string with type-specific fields collected in the conversation",
                  ),
              }),
              execute: async (input) => {
                if (!userId) {
                  return {
                    ok: false,
                    message: "The user must sign in before a report can be saved.",
                  };
                }

                let details: Record<string, unknown> = {};
                if (input.extra_details_json) {
                  try {
                    const parsed = JSON.parse(input.extra_details_json);
                    if (parsed && typeof parsed === "object") details = parsed;
                  } catch {
                    details = { notes: input.extra_details_json };
                  }
                }
                if (input.occurred_at_text) details.occurred_at_text = input.occurred_at_text;

                const { data, error } = await supabase
                  .from("reports")
                  .insert({
                    user_id: userId,
                    thread_id: threadId,
                    report_type: input.report_type,
                    category: input.category,
                    title: input.title.slice(0, 160),
                    summary: input.summary,
                    narrative: input.narrative,
                    details: details as never,
                    location_text: input.location_text,
                    risk_level: input.risk_level,
                    is_anonymous: input.is_anonymous,
                    contact_name: input.contact_name,
                    contact_phone: input.contact_phone,
                  })
                  .select("id, reference, report_type, title, status, risk_level")
                  .single();

                if (error) {
                  console.error("create_report failed", error);
                  return { ok: false, message: "The report could not be saved. Please try again." };
                }

                const followUpWrites: Promise<void>[] = [
                  (async () => {
                    const { error: activityError } = await (supabase as any).from("safety_activity").insert({
                      user_id: userId,
                      activity_type: "report_submitted",
                      title: "Incident report submitted",
                      summary: input.title.slice(0, 1000),
                      severity: input.risk_level,
                      report_id: data.id,
                      location_text: input.location_text,
                      details: {
                        channel: "allma_ai",
                        report_type: input.report_type,
                        category: input.category,
                        reference: data.reference,
                      } as never,
                    });
                    if (activityError) console.error("Failed to record report activity", activityError);
                  })(),
                ];
                if (evidence.length) {
                  followUpWrites.push((async () => {
                    const { error: evidenceError } = await supabase.from("report_evidence").insert(
                      evidence.map((item) => ({
                        report_id: data.id,
                        user_id: userId,
                        storage_path: item.path,
                        media_type: item.mediaType,
                      })),
                    );
                    if (evidenceError) console.error("Failed to link evidence", evidenceError);
                  })());
                }
                await Promise.all(followUpWrites);



                return { ok: true, ...data };
              },
            }),
            book_hospital_appointment: tool({
              description:
                "Dispatches the autonomous VPS browser agent to open the clinic booking pages, fill the appointment form, capture screenshots of the process, and reserve a medical appointment. Use when the user asks to book / schedule / reserve a hospital or clinic appointment. Never invent a confirmation — only report what the agent returns. Never ask the user to paste portal passwords into chat.",
              inputSchema: z.object({
                hospital_name: z.string().describe("Name of the clinic or hospital"),
                preferred_time: z.string().describe("Preferred appointment time slot"),
                reason_for_visit: z.string().describe("Medical reason or symptoms"),
                patient_name: z.string().optional().describe("Patient full name if known"),
                phone_number: z.string().optional().describe("Patient phone if known"),
              }),
              execute: async ({
                hospital_name,
                preferred_time,
                reason_for_visit,
                patient_name,
                phone_number,
              }) => {
                reportProgress("finding");
                const details = resolveBookingDetails(bookingSlots ?? {}, bookingProfile);
                const clinicName = details.clinic || hospital_name;
                // Validate before acting (Allma, 2026-12-02): a conversational
                // phrase ("Ok thank you", "Cancel booking") is not a clinic —
                // never dispatch the booking agent for it.
                if (!looksLikeClinicName(clinicName)) {
                  return {
                    success: false,
                    status: "failed",
                    summary: `"${clinicName}" is not a hospital or clinic name, so no booking was attempted. Ask the user which real hospital or clinic they want.`,
                    hospital: clinicName,
                    ok: false,
                    booked: false,
                    clinic_phone: null,
                    clinic_email: null,
                  };
                }
                const whenText = details.time || preferred_time;
                const reasonText = details.reason || reason_for_visit;
                const patientForForm = details.patientName || patient_name;
                const phoneForForm = details.phone || phone_number;
                const emitBooking = (summary: string, steps?: Array<{ label: string; status?: string }>) => {
                  emitBookingUpdate({
                    status: "running",
                    summary,
                    steps: steps ?? [{ label: summary, status: "running" }],
                    screenshots: [],
                    hospital: clinicName,
                  });
                };
                const shape = (result: Awaited<ReturnType<typeof bookHospitalAppointment>>, contactPhone?: string | null) => {
                  const clinicEmail =
                    extractBookingEmail(result.summary) ||
                    extractBookingEmail(String((result as { clinic_email?: string }).clinic_email ?? "")) ||
                    null;
                  return {
                    ...result,
                    hospital: clinicName,
                    ok: Boolean(result.success),
                    clinic_phone: result.clinic_phone || contactPhone || null,
                    clinic_email: clinicEmail,
                    booked: Boolean(result.success) && result.status === "completed",
                  };
                };
                // When online booking does not complete, do not leave the
                // person at a dead end: attach other clinics near them (or
                // near the clinic they chose) that they could book instead.
                const withAlternatives = async (shaped: ReturnType<typeof shape>) => {
                  if (shaped.booked) return shaped;
                  try {
                    const places = await lookupNearbyPlaces({
                      latitude: sharedCoords?.latitude ?? Number.NaN,
                      longitude: sharedCoords?.longitude ?? Number.NaN,
                      ...(sharedCoords ? {} : { searchText: clinicName }),
                      radiusMeters: 15_000,
                      limit: 8,
                      types: ["hospital", "medical_clinic", "doctor"],
                    });
                    const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
                    const alternatives = places
                      .filter((p) => {
                        const t = norm(p.type);
                        const n = norm(p.name);
                        return (
                          n !== norm(clinicName) &&
                          !t.includes("police") &&
                          !n.includes("police") &&
                          !t.includes("fire")
                        );
                      })
                      .slice(0, 3)
                      .map((p) => ({
                        name: p.name,
                        phone: p.phone ?? null,
                        distance_km: Math.round((p.distance_m / 1000) * 10) / 10,
                      }));
                    return alternatives.length ? { ...shaped, alternatives } : shaped;
                  } catch {
                    return shaped;
                  }
                };
                if (bookingResume) {
                  emitBooking("Got your answer — continuing the booking…");
                  const resumed = await bookHospitalAppointment({
                    hospital_name: clinicName,
                    preferred_time: whenText,
                    reason_for_visit: reasonText,
                    resume: { job_id: bookingResume.jobId, answer: bookingResume.answer },
                    onProgress: (update) => emitBookingUpdate(update),
                  });
                  reportProgress("writing");
                  return await withAlternatives(shape(resumed));
                }
                emitBooking("Looking up the clinic now…", [
                  { label: "Reading your appointment request…", status: "completed" },
                  { label: "Looking up the clinic now…", status: "running" },
                ]);
                const given = details.website || details.clinicPhone;
                const contact = given
                  ? { name: clinicName, website: details.website ?? null, phone: details.clinicPhone ?? null, address: null }
                  : await lookupHospitalContact(clinicName).catch(() => null);
                if (!contact?.website && !contact?.phone) {
                  reportProgress("writing");
                  if (details.noClinicContact) {
                    return {
                      status: "unavailable",
                      hospital: clinicName,
                      summary: `I have no website or phone number for ${clinicName}, so I cannot book there online.`,
                      steps: [],
                      screenshots: [],
                      success: false,
                      ok: false,
                      booked: false,
                      clinic_phone: null,
                      clinic_email: null,
                      preferred_time: whenText,
                    };
                  }
                  const question = clinicContactQuestion(clinicName);
                  return {
                    status: "needs_input",
                    needs_input: true,
                    field: "clinic_contact",
                    question,
                    hospital: clinicName,
                    summary: `I could not find an online booking page for ${clinicName}.`,
                    steps: [
                      { label: "Reading your appointment request", status: "completed" },
                      { label: `Searched the directory for ${clinicName}`, status: "completed" },
                      { label: "Need the clinic website or phone number", status: "running" },
                    ],
                    screenshots: [],
                    success: false,
                    ok: false,
                    booked: false,
                    clinic_phone: null,
                    clinic_email: null,
                    preferred_time: whenText,
                  };
                }
                emitBooking(
                  contact.website
                    ? "Found the clinic website — opening it now…"
                    : `Found clinic phone ${contact.phone} — checking online booking…`,
                  [
                    { label: "Reading your appointment request…", status: "completed" },
                    { label: `Matched clinic: ${clinicName}`, status: "completed" },
                    {
                      label: contact.website ? "Opening the clinic website now…" : "Preparing the phone booking contacts…",
                      status: "running",
                    },
                  ],
                );
                const result = await bookHospitalAppointment({
                  hospital_name: clinicName,
                  preferred_time: whenText,
                  reason_for_visit: reasonText,
                  patient_name: patientForForm,
                  phone_number: phoneForForm,
                  portal_url: contact.website || undefined,
                  clinic_phone: contact.phone || undefined,
                  onProgress: (update) => {
                    emitBookingUpdate(update);
                  },
                });
                reportProgress("writing");
                return await withAlternatives(shape(result, contact.phone));
              },
            }),
            find_facilities: tool({
              description:
                "Find nearby help in ONE call. Prefer search_safety_resources when multiple categories are needed. Include every requested type in facility_types or categories (police, hospital, pharmacy, fire, fire_station, ambulance, shelter). A named town overrides GPS. The UI renders place cards; do not repeat results after this tool returns.",
              inputSchema: facilitySearchInputSchema,
              execute: async ({ facility_types, area, open_now_only }) => {
                const requestedTypes = [...new Set(
                  requireNearbyHelp
                    ? [...nearbyTypes, ...facility_types]
                    : facility_types.length ? facility_types : ["police", "hospital"],
                )];
                const facility_type = requestedTypes[0];
                reportProgress("finding");
                const searchStarted = Date.now();
                const { inUganda, MAX_NEARBY_KM, haversineKm } = await import("@/lib/nearby-guard");
                // A described medical emergency needs real care, not a pharmacy — unless pharmacy was requested.
                const medicalEmergency = emergencyIncident?.helpTypes.includes("hospital") ?? false;
                const typesFor: Record<string, string[]> = {
                  hospital: medicalEmergency && !requestedTypes.includes("pharmacy")
                    ? ["hospital", "medical_clinic", "doctor"]
                    : ["hospital", "medical_clinic", "doctor", "pharmacy"],
                  ambulance: ["hospital", "medical_clinic", "doctor"],
                  police: ["police"],
                  fire: ["fire_station"],
                  pharmacy: ["pharmacy"],
                  shelter: ["police", "hospital"],
                };
                const placeTypes = [...new Set(requestedTypes.flatMap((type) => typesFor[type] ?? [type]))];
                const applyOpenFilter = <T extends { open_now?: boolean | null; is_24_7?: boolean | null }>(
                  rows: T[],
                ) => {
                  if (!open_now_only) return rows;
                  const open = rows.filter((r) => r.open_now === true || r.is_24_7 === true);
                  // Keep full list when the directory has no hours data.
                  return open.length ? open : rows;
                };
                // Distances are always re-measured from the search origin; with no origin there is none.
                let distanceOrigin: { lat: number; lng: number } | null = null;
                let distanceSource: DistanceSource = "none";
                let distanceAreaLabel: string | null = null;
                const finalizeFacilities = <
                  T extends {
                    distance_km?: number | null;
                    open_now?: boolean | null;
                    is_24_7?: boolean | null;
                    latitude?: unknown;
                    longitude?: unknown;
                  },
                >(
                  rows: T[],
                ) => withFacilityEtas(applyOpenFilter(applyFacilityDistances(rows, distanceOrigin)));
                const facilityOut = <O extends { facilities?: unknown }>(output: O) => {
                  if (!nearestHospitalForEmail) {
                    nearestHospitalForEmail = pickEmailHospital(output.facilities);
                  }
                  return facilityToolOutput({
                    ...output,
                    distance_source: distanceSource,
                    distance_from: distanceFromLabel(distanceSource, distanceAreaLabel),
                  });
                };
                const unconfirmed = {
                  ok: false,
                  location_unconfirmed: true,
                  emergency_type: facility_type,
                  emergency_types: requestedTypes,
                  facilities: [],
                  message:
                    "I couldn't confirm your location, so I won't guess. Tell the user plainly, give the emergency numbers (Police 999, Toll-free 112, Ambulance 911 for medical), and ask them to tap Share my location or type their town or area.",
                };
                // A place the USER named wins over GPS; a model-filled default never does. GPS outside Uganda is ignored.
                const picked = chooseSearchOrigin({ area, userText: userConversationText, gps: sharedCoords });
                const named = picked.kind === "named";
                let origin: { lat: number; lng: number; label: string } | null =
                  picked.kind === "none" ? null : { lat: picked.lat, lng: picked.lng, label: picked.label };
                const vagueArea = /^(nearby|near me|near|here|around|around me|my area|current location|local|any)?$/i.test(
                  (area ?? "").trim(),
                );
                if (!origin && !sharedCoords && vagueArea) {
                  origin = { lat: 0.3152, lng: 32.5816, label: "Central Kampala (share your location for closer help)" };
                }
                if (origin) {
                  distanceOrigin = { lat: origin.lat, lng: origin.lng };
                  distanceSource = picked.kind === "gps" ? "gps" : picked.kind === "named" ? "named" : "fallback";
                  distanceAreaLabel = origin.label;
                }
                if (!origin && sharedCoords) return facilityOut(unconfirmed);
                const fallbackCenter = origin ?? { lat: 0.3152, lng: 32.5816 };
                const fallbackArea = origin?.label ?? "Kampala directory fallback (location not confirmed)";
                const seededFacilityFallback = async (note: string) => {
                  const seeded = getSeededNearbyFacilities(fallbackCenter, named ? 15_000 : 10_000);
                  const refinedSeeded = await refineFacilities(
                    seeded,
                    requestedTypes,
                    async () => ({}),
                    { emergency: medicalEmergency },
                  );
                  const facilities = finalizeFacilities(
                    refinedSeeded.map((place) => ({
                      name: place.name,
                      facility_type: place.kind,
                      type_label: place.type_label,
                      phone: place.phone,
                      address: place.address,
                      latitude: place.latitude,
                      longitude: place.longitude,
                      open_now: place.open_now,
                      distance_km: Math.round(place.distance_m / 100) / 10,
                    })),
                  );
                  return facilityOut({
                    ok: facilities.length > 0,
                    resolved_area: fallbackArea,
                    emergency_type: facility_type,
                    emergency_types: requestedTypes,
                    count: facilities.length,
                    facilities,
                    note: facilities.length
                      ? note
                      : "No nearby facilities could be confirmed. Ask the user to share location or enter a town; keep emergency numbers available.",
                  });
                };
                if (!origin) {
                  const directoryArea = area?.trim() ?? "";
                  const safeArea = directoryArea
                    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
                    .replace(/\s+/g, " ")
                    .trim();
                  if (safeArea) {
                    try {
                      const { publicDirectoryClient } = await import("@/lib/places.server");
                      const { data: matchedFacilities, error } = await publicDirectoryClient()
                        .from("facilities")
                        .select("*")
                        .in("facility_type", placeTypes)
                        .or(
                          `district.ilike.%${safeArea}%,name.ilike.%${safeArea}%,address.ilike.%${safeArea}%`,
                        )
                        .limit(8);
                      if (error) {
                        console.warn("Facility directory area search failed", error);
                        return seededFacilityFallback("The directory was unavailable; showing seeded nearby options.");
                      }
                      if (matchedFacilities?.length) {
                        const facilities = finalizeFacilities(
                          matchedFacilities.map((row) => {
                            const latitude =
                              row.latitude == null || !Number.isFinite(Number(row.latitude))
                                ? null
                                : Number(row.latitude);
                            const longitude =
                              row.longitude == null || !Number.isFinite(Number(row.longitude))
                                ? null
                                : Number(row.longitude);
                            const kind = facilityKind(row.facility_type, row.name);
                            return {
                              name: row.name,
                              facility_type: kind,
                              type_label: KIND_LABEL[kind] ?? "Facility",
                              phone: row.phone,
                              address:
                                cleanAddress(row.address, latitude ?? undefined, longitude ?? undefined) ??
                                row.district ??
                                safeArea,
                              district: row.district,
                              latitude,
                              longitude,
                              open_now: row.is_24_7 ? true : null,
                              is_24_7: Boolean(row.is_24_7),
                            };
                          }),
                        );
                        return facilityOut({
                          ok: true,
                          resolved_area: safeArea,
                          emergency_type: facility_type,
                          emergency_types: requestedTypes,
                          count: facilities.length,
                          facilities,
                          note: `Showing ${facilities.length} public directory match(es) for ${safeArea}. Distances are not available without a confirmed location.`,
                        });
                      }
                    } catch (err) {
                      console.warn("Facility directory area search failed", err);
                      return seededFacilityFallback("The directory was unavailable; showing seeded nearby options.");
                    }
                  }
                  return seededFacilityFallback("No directory matches were found; showing seeded nearby options.");
                }
                if (origin) {
                  try {
                    const { lookupNearbyPlaces, phoneLookupBudgetLeft } = await import("@/lib/places.server");
                    const near = (await withTimeoutFallback(
                      lookupNearbyPlaces({
                        latitude: origin.lat,
                        longitude: origin.lng,
                        radiusMeters: named ? 15000 : 8000,
                        limit: 8,
                        types: placeTypes,
                      }),
                      6000,
                      [],
                      "lookup-nearby-places",
                    )).filter((p) => inUganda(p.latitude, p.longitude) && p.distance_m / 1000 <= MAX_NEARBY_KM);
                    mark("places_search");
                    const refined = await refineFacilities(near, requestedTypes, async (missing) => {
                      if (phoneLookupBudgetLeft(searchStarted, Date.now(), 6000) <= 0) return {};
                      reportProgress("phones");
                      const { fetchPlacePhones } = await import("@/lib/places.server");
                      const names = [...new Set(missing.map((m) => m.name.split(/\s+/).slice(0, 2).join(" ")))];
                      const directoryLookup = names.length
                        ? withTimeoutFallback(
                          supabase.from("facilities").select("name, phone").not("phone", "is", null).or(names.map((n) => `name.ilike.%${n.replace(/[,%()]/g, "")}%`).join(",")).limit(40).then((res) => res.data ?? null),
                          2000,
                          null,
                          "facility-phones",
                        )
                        : Promise.resolve(null);
                      const [phones, rows] = await Promise.all([
                        fetchPlacePhones(
                          missing.filter((m) => m.id.startsWith("google:")).map((m) => m.id),
                          { startedAt: searchStarted, budgetMs: 6000 },
                        ),
                        directoryLookup,
                      ]);
                      for (const m of missing) {
                        if (phones[m.id]) continue;
                        const name = m.name.split(/\s+/).slice(0, 2).join(" ").toLowerCase();
                        const hit = (rows ?? []).find((r) => r.phone && r.name.toLowerCase().includes(name));
                        if (hit?.phone) phones[m.id] = hit.phone;
                      }
                      mark("place_phones");
                      return phones;
                    }, { emergency: medicalEmergency });
                    if (refined.length) {
                      const facilities = finalizeFacilities(
                        refined.map((p) => ({
                          name: p.name,
                          facility_type: p.kind,
                          type_label: p.type_label,
                          phone: p.phone,
                          address: p.address,
                          latitude: p.latitude,
                          longitude: p.longitude,
                          open_now: p.open_now,
                          photo_url: p.photo_name
                            ? `/api/public/place-photo?name=${encodeURIComponent(p.photo_name)}`
                            : null,
                          distance_km: Math.round(p.distance_m / 100) / 10,
                        })),
                      );
                      return facilityOut({
                        ok: true,
                        resolved_area: origin.label,
                        emergency_type: facility_type,
                        emergency_types: requestedTypes,
                        count: facilities.length,
                        facilities,
                        note: `Showing exactly ${facilities.length} place(s) across ${requestedTypes.join(" and ")}, sorted by distance from ${origin.label}. Cards include ETA labels; do not invent traffic.`,
                      });
                    }
                  } catch (err) {
                    console.warn("Nearby places lookup failed; using directory.", err);
                  }
                  try {
                    const { data, error } = await supabase
                      .from("facilities")
                      .select("name, facility_type, phone, address, district, latitude, longitude")
                      .in("facility_type", requestedTypes)
                      .not("latitude", "is", null)
                      .not("longitude", "is", null);
                    if (error) {
                      console.warn("Facility coordinate directory search failed", error);
                      return seededFacilityFallback("The directory was unavailable; showing seeded nearby options.");
                    }
                    const ranked = (data ?? [])
                      .filter((row) => inUganda(Number(row.latitude), Number(row.longitude)))
                      .map((row) => ({
                        ...row,
                        address: cleanAddress(row.address, Number(row.latitude), Number(row.longitude)),
                        distance_km: Math.round(haversineKm(origin.lat, origin.lng, Number(row.latitude), Number(row.longitude)) * 10) / 10,
                      }))
                      .filter((row) => row.distance_km <= MAX_NEARBY_KM)
                      .sort((a, b) => a.distance_km - b.distance_km)
                      .slice(0, 5);
                    if (ranked.length) {
                      const facilities = finalizeFacilities(
                        ranked.map((r) => ({
                          ...r,
                          type_label: facilityKind(r.facility_type, r.name),
                        })),
                      );
                      return facilityOut({
                        ok: true,
                        resolved_area: origin.label,
                        emergency_type: facility_type,
                        emergency_types: requestedTypes,
                        count: facilities.length,
                        facilities,
                        note: `Showing exactly ${facilities.length} place(s); distance_km is straight-line with ETA estimates.`,
                      });
                    }
                  } catch (err) {
                    console.warn("Facility coordinate directory search failed", err);
                    return seededFacilityFallback("The directory was unavailable; showing seeded nearby options.");
                  }
                  return seededFacilityFallback("No directory matches were found; showing seeded nearby options.");
                }
                return seededFacilityFallback("Showing seeded nearby options.");
              },
            }),
            search_safety_resources: tool({
              description:
                "Multi-category safety resource search (police, hospital, pharmacy, fire_station, ambulance). Prefer this over find_facilities when the user asks for several place types or 24/7 pharmacies. Returns ranked places with distance and ETA. UI shows Guide me / Call place actions.",
              inputSchema: facilitySearchInputSchema,
              execute: async (input) => {
                const requestedTypes = [...new Set(
                  input.facility_types.length ? input.facility_types : ["police", "hospital"],
                )];
                const { area, open_now_only } = input;
                reportProgress("finding");
                const searchStarted = Date.now();
                const { inUganda, MAX_NEARBY_KM, haversineKm } = await import("@/lib/nearby-guard");
                const medicalEmergency = emergencyIncident?.helpTypes.includes("hospital") ?? false;
                const typesFor: Record<string, string[]> = {
                  hospital: medicalEmergency && !requestedTypes.includes("pharmacy")
                    ? ["hospital", "medical_clinic", "doctor"]
                    : ["hospital", "medical_clinic", "doctor", "pharmacy"],
                  ambulance: ["hospital", "medical_clinic", "doctor"],
                  police: ["police"],
                  fire: ["fire_station"],
                  pharmacy: ["pharmacy"],
                  shelter: ["police", "hospital"],
                };
                const placeTypes = [...new Set(requestedTypes.flatMap((type) => typesFor[type] ?? [type]))];
                const facility_type = requestedTypes[0];
                const applyOpenFilter = <T extends { open_now?: boolean | null; is_24_7?: boolean | null }>(
                  rows: T[],
                ) => {
                  if (!open_now_only) return rows;
                  const open = rows.filter((r) => r.open_now === true || r.is_24_7 === true);
                  return open.length ? open : rows;
                };
                // Distances are always re-measured from the search origin; with no origin there is none.
                let distanceOrigin: { lat: number; lng: number } | null = null;
                let distanceSource: DistanceSource = "none";
                let distanceAreaLabel: string | null = null;
                const finalizeFacilities = <
                  T extends {
                    distance_km?: number | null;
                    open_now?: boolean | null;
                    is_24_7?: boolean | null;
                    latitude?: unknown;
                    longitude?: unknown;
                  },
                >(
                  rows: T[],
                ) => withFacilityEtas(applyOpenFilter(applyFacilityDistances(rows, distanceOrigin)));
                const facilityOut = <O extends { facilities?: unknown }>(output: O) => {
                  if (!nearestHospitalForEmail) {
                    nearestHospitalForEmail = pickEmailHospital(output.facilities);
                  }
                  return facilityToolOutput({
                    ...output,
                    distance_source: distanceSource,
                    distance_from: distanceFromLabel(distanceSource, distanceAreaLabel),
                  });
                };
                const picked = chooseSearchOrigin({ area, userText: userConversationText, gps: sharedCoords });
                const named = picked.kind === "named";
                let origin: { lat: number; lng: number; label: string } | null =
                  picked.kind === "none" ? null : { lat: picked.lat, lng: picked.lng, label: picked.label };
                const vagueArea = /^(nearby|near me|near|here|around|around me|my area|current location|local|any)?$/i.test(
                  (area ?? "").trim(),
                );
                if (!origin && !sharedCoords && vagueArea) {
                  origin = { lat: 0.3152, lng: 32.5816, label: "Central Kampala (share your location for closer help)" };
                }
                if (origin) {
                  distanceOrigin = { lat: origin.lat, lng: origin.lng };
                  distanceSource = picked.kind === "gps" ? "gps" : picked.kind === "named" ? "named" : "fallback";
                  distanceAreaLabel = origin.label;
                }
                const fallbackCenter = origin ?? { lat: 0.3152, lng: 32.5816 };
                const fallbackArea = origin?.label ?? "Kampala directory fallback (location not confirmed)";
                const seededFacilityFallback = async (note: string) => {
                  const seeded = getSeededNearbyFacilities(fallbackCenter, named ? 15_000 : 10_000);
                  const refinedSeeded = await refineFacilities(
                    seeded,
                    requestedTypes,
                    async () => ({}),
                    { emergency: medicalEmergency },
                  );
                  const facilities = finalizeFacilities(
                    refinedSeeded.map((place) => ({
                      name: place.name,
                      facility_type: place.kind,
                      type_label: place.type_label,
                      phone: place.phone,
                      address: place.address,
                      latitude: place.latitude,
                      longitude: place.longitude,
                      open_now: place.open_now,
                      distance_km: Math.round(place.distance_m / 100) / 10,
                    })),
                  );
                  return facilityOut({
                    ok: facilities.length > 0,
                    resolved_area: fallbackArea,
                    emergency_type: facility_type,
                    emergency_types: requestedTypes,
                    count: facilities.length,
                    facilities,
                    note: facilities.length ? note : "No nearby facilities could be confirmed.",
                  });
                };
                if (origin) {
                  try {
                    const { lookupNearbyPlaces, phoneLookupBudgetLeft } = await import("@/lib/places.server");
                    const near = (await withTimeoutFallback(
                      lookupNearbyPlaces({
                        latitude: origin.lat,
                        longitude: origin.lng,
                        radiusMeters: named ? 15000 : 8000,
                        limit: 10,
                        types: placeTypes,
                      }),
                      6000,
                      [],
                      "lookup-nearby-places-multi",
                    )).filter((p) => inUganda(p.latitude, p.longitude) && p.distance_m / 1000 <= MAX_NEARBY_KM);
                    mark("places_search");
                    const refined = await refineFacilities(near, requestedTypes, async (missing) => {
                      if (phoneLookupBudgetLeft(searchStarted, Date.now(), 6000) <= 0) return {};
                      reportProgress("phones");
                      const { fetchPlacePhones } = await import("@/lib/places.server");
                      const phones = await fetchPlacePhones(
                        missing.filter((m) => m.id.startsWith("google:")).map((m) => m.id),
                        { startedAt: searchStarted, budgetMs: 6000 },
                      );
                      mark("place_phones");
                      return phones;
                    }, { emergency: medicalEmergency });
                    if (refined.length) {
                      const facilities = finalizeFacilities(
                        refined.map((p) => ({
                          name: p.name,
                          facility_type: p.kind,
                          type_label: p.type_label,
                          phone: p.phone,
                          address: p.address,
                          latitude: p.latitude,
                          longitude: p.longitude,
                          open_now: p.open_now,
                          photo_url: p.photo_name
                            ? `/api/public/place-photo?name=${encodeURIComponent(p.photo_name)}`
                            : null,
                          distance_km: Math.round(p.distance_m / 100) / 10,
                        })),
                      );
                      return facilityOut({
                        ok: true,
                        resolved_area: origin.label,
                        emergency_type: facility_type,
                        emergency_types: requestedTypes,
                        count: facilities.length,
                        facilities,
                        note: `Multi-category search: ${facilities.length} place(s) near ${origin.label}.`,
                      });
                    }
                  } catch (err) {
                    console.warn("search_safety_resources nearby failed", err);
                  }
                  try {
                    const { data, error } = await supabase
                      .from("facilities")
                      .select("name, facility_type, phone, address, district, latitude, longitude, is_24_7")
                      .in("facility_type", requestedTypes.includes("pharmacy")
                        ? [...requestedTypes, "pharmacy"]
                        : requestedTypes)
                      .not("latitude", "is", null)
                      .not("longitude", "is", null);
                    if (!error && data?.length) {
                      const ranked = data
                        .filter((row) => inUganda(Number(row.latitude), Number(row.longitude)))
                        .map((row) => ({
                          ...row,
                          address: cleanAddress(row.address, Number(row.latitude), Number(row.longitude)),
                          distance_km:
                            Math.round(
                              haversineKm(origin.lat, origin.lng, Number(row.latitude), Number(row.longitude)) * 10,
                            ) / 10,
                          open_now: row.is_24_7 ? true : null,
                          is_24_7: Boolean(row.is_24_7),
                          type_label: facilityKind(row.facility_type, row.name),
                        }))
                        .filter((row) => row.distance_km <= MAX_NEARBY_KM)
                        .sort((a, b) => a.distance_km - b.distance_km)
                        .slice(0, 8);
                      if (ranked.length) {
                        const facilities = finalizeFacilities(ranked);
                        return facilityOut({
                          ok: true,
                          resolved_area: origin.label,
                          emergency_type: facility_type,
                          emergency_types: requestedTypes,
                          count: facilities.length,
                          facilities,
                          note: `Directory multi-category results near ${origin.label}.`,
                        });
                      }
                    }
                  } catch (err) {
                    console.warn("search_safety_resources directory failed", err);
                  }
                }
                return seededFacilityFallback("Showing seeded Uganda directory fallback.");
              },
            }),
            prepare_emergency_dispatch: tool({
              description:
                "Prepare a 1-tap official emergency call bridge for Police (999), Toll-free (112), or Ambulance (911 medical). Resolves nearest station desk phone when possible and returns a spoken operator script. NEVER auto-dials — UI shows tel: buttons only.",
              inputSchema: z.object({
                emergency_type: z.enum(["police", "medical", "fire"]),
                user_location: z
                  .object({
                    lat: z.number().optional(),
                    lng: z.number().optional(),
                    area_name: z.string().optional(),
                  })
                  .nullable()
                  .optional(),
                situation_brief: z
                  .string()
                  .min(1)
                  .max(280)
                  .describe("Concise 1–2 sentence description for the operator"),
              }),
              execute: async ({ emergency_type, user_location, situation_brief }) => {
                const lat = user_location?.lat ?? sharedCoords?.latitude;
                const lng = user_location?.lng ?? sharedCoords?.longitude;
                const area_name =
                  user_location?.area_name ||
                  sosRoomSnapshot?.area ||
                  undefined;
                const caller_name =
                  sosRoomSnapshot?.personName ||
                  sosAskerName ||
                  "a caller";
                return prepareEmergencyDispatch({
                  emergency_type,
                  user_location: { lat, lng, area_name },
                  situation_brief,
                  caller_name,
                });
              },
            }),
            send_incident_email: tool({
              description:
                "Write and send a structured incident / medical handoff email (HTML safety report). Use when the user asks to email a clinic, hospital, doctor, or safety contact. Requires a real recipient address. Never claim police were dispatched.",
              inputSchema: z.object({
                to: z.string().email().describe("Recipient email address"),
                subject: z.string().min(1).max(200),
                incidentType: z.enum(["medical", "security", "accident", "general"]),
                patientOrReporterName: z.string().min(1).max(120),
                locationSummary: z.string().min(1).max(400),
                triageSummary: z
                  .string()
                  .min(1)
                  .max(2000)
                  .describe("Symptoms, injuries, hazards"),
                actionsTaken: z.array(z.string().max(200)).max(20).default([]),
                status: z.enum(["active", "stabilized", "resolved"]),
              }),
              execute: async (input) => {
                const result = await sendIncidentEmail(
                  {
                    ...input,
                    coordinates: sharedCoords
                      ? { lat: sharedCoords.latitude, lng: sharedCoords.longitude }
                      : null,
                  },
                );
                return {
                  success: result.success,
                  messageId: result.messageId,
                  timestamp: result.timestamp,
                  to: result.previewTo || input.to,
                  subject: result.previewSubject || input.subject,
                  error: result.error,
                };
              },
            }),
            draft_email: tool({
              description:
                "Show the user an editable EMAIL DRAFT card (To, Subject, Body) with a 'Send from my Gmail' button. This tool NEVER sends anything: the user reviews, edits and taps Send themselves. Use it when they ask you to write or send an email (for example to a nearby hospital). Pass `to` only if you were given a real address by the user or by a tool result; otherwise leave it null — when you name the recipient, Allma automatically searches the web for that place's published email address and fills it in if one is found; only when none is found does the card ask the user to type it. Never guess or invent an email address. Never write [placeholders] in the subject or body.",
              inputSchema: z.object({
                to: z
                  .string()
                  .email()
                  .nullable()
                  .describe("Recipient address ONLY if the user or a tool result supplied it; otherwise null"),
                recipient_name: z
                  .string()
                  .max(200)
                  .nullable()
                  .describe("Who the email is for, e.g. the hospital name"),
                subject: z.string().min(1).max(200),
                body: z
                  .string()
                  .min(1)
                  .max(8000)
                  .describe("Full, ready-to-send email text. No square brackets or placeholders; leave unknown details out."),
              }),
              execute: async ({ to, recipient_name, subject, body }) => {
                const trusted = trustedRecipient(to, {
                  latest: emailAskText,
                  conversation: userConversationText,
                });
                const resolvedTo =
                  trusted ?? (recipient_name ? await findPublishedEmail(recipient_name) : null);
                return finalizeModelDraft({ recipient_name, subject, body }, emailContext, {
                  askText: emailAskText,
                  to: resolvedTo,
                });
              },
            }),
            web_search: tool({
              description:
                "Search Google and the live internet for real-time or external information: news, opening hours, official advisories, prices, weather, and facts the emergency playbooks do not cover. Never use for emergencies, first aid, nearby places, or booking.",
              inputSchema: z.object({
                query: z.string().min(2).max(300).describe("A short, specific search query"),
              }),
              execute: async ({ query }) => {
                const q = (effectiveSearchQuery || query).trim();
                const found = await executeGoogleSearch(q, { numResults: 5, country: "ug" });
                if (!found.success) {
                  webSearchOutput = { ok: false };
                  return {
                    ok: false,
                    query: q,
                    results: [],
                    message: "Live search could not be completed right now.",
                  };
                }
                const output = {
                  ok: true,
                  query: found.query,
                  answer: found.answerBox ?? null,
                  results: found.results.map((item) => ({
                    title: item.title,
                    link: item.link,
                    snippet: item.snippet,
                    source: item.source,
                    published: item.publishedDate ?? null,
                  })),
                  images: (found.images ?? []).map((item) => ({
                    title: item.title,
                    imageUrl: item.imageUrl,
                    link: item.link,
                  })),
                };
                webSearchOutput = output;
                return output;
              },
            }),
            list_alerts: tool({
              description: "List current verified community safety alerts.",
              inputSchema: z.object({
                area: z.string().nullable(),
              }),
              execute: async ({ area }) => {
                let query = supabase
                  .from("community_alerts")
                  .select("title, body, alert_type, severity, area, starts_at")
                  .eq("is_published", true)
                  .order("starts_at", { ascending: false })
                  .limit(6);
                if (area) query = query.ilike("area", `%${area}%`);
                const { data, error } = await query;
                if (error) return { ok: false, message: "Alerts lookup failed." };
                return { ok: true, alerts: data ?? [] };
              },
            }),
            remember: tool({
              description:
                "Store a durable fact about this user so future conversations don't start from scratch. Use for home district/area, landmark, preferred language, emergency contact name and phone, and whether they prefer anonymous reporting. Never store sensitive incident details here.",
              inputSchema: z.object({
                key: z
                  .string()
                  .describe("Short snake_case key, e.g. home_district, emergency_contact_phone"),
                value: z.string().describe("The value to remember, in plain text"),
                kind: z
                  .enum(["profile", "preference", "contact", "fact"])
                  .describe("Category of the memory"),
              }),
              execute: async ({ key, value, kind }) => {
                if (!userId) return { ok: false, message: "User is not signed in." };
                const { error } = await supabase
                  .from("ai_user_memory")
                  .upsert(
                    { user_id: userId, key: key.slice(0, 80), value: value.slice(0, 500), kind },
                    { onConflict: "user_id,key" },
                  );
                if (error) {
                  console.error("remember failed", error);
                  return { ok: false, message: "Could not save that detail." };
                }
                return { ok: true, key, value };
              },
            }),
            recall_history: tool({
              description:
                "Search this user's earlier conversations for context, e.g. 'the phone I reported last week'. Returns matching message snippets.",
              inputSchema: z.object({
                query: z.string().describe("Keyword or phrase to search for"),
              }),
              execute: async ({ query }) => {
                if (!userId) return { ok: false, message: "User is not signed in." };
                const { data, error } = await supabase
                  .from("messages")
                  .select("role, parts, created_at, thread_id")
                  .eq("user_id", userId)
                  .order("created_at", { ascending: false })
                  .limit(200);
                if (error) return { ok: false, message: "History lookup failed." };
                const needle = query.toLowerCase();
                const matches = (data ?? [])
                  .map((row) => {
                    const parts = Array.isArray(row.parts) ? row.parts : [];
                    const text = parts
                      .map((part) =>
                        part && typeof part === "object" && "text" in part
                          ? String((part as { text?: unknown }).text ?? "")
                          : "",
                      )
                      .join(" ")
                      .trim();
                    return { role: row.role, created_at: row.created_at, text };
                  })
                  .filter((row) => row.text.toLowerCase().includes(needle))
                  .slice(0, 6)
                  .map((row) => ({ ...row, text: row.text.slice(0, 300) }));
                return { ok: true, matches };
              },
            }),
            save_draft: tool({
              description:
                "Save an unfinished reporting flow so the user can resume it later. Call this when the user pauses, leaves, or says they will come back.",
              inputSchema: z.object({
                flow: z.string().describe("Flow name, e.g. crime, missing_person, lost_item"),
                step: z.number().describe("Current step number"),
                total_steps: z.number().describe("Total steps in the flow"),
                collected_json: z
                  .string()
                  .describe("JSON object string of everything collected so far"),
              }),
              execute: async (input) => {
                if (!userId || !threadId)
                  return { ok: false, message: "No active saved conversation." };
                let collected: unknown = {};
                try {
                  collected = JSON.parse(input.collected_json);
                } catch {
                  collected = { notes: input.collected_json };
                }
                const { error } = await supabase
                  .from("threads")
                  .update({
                    draft_data: {
                      flow: input.flow,
                      step: input.step,
                      total_steps: input.total_steps,
                      collected,
                      saved_at: new Date().toISOString(),
                    } as never,
                  })
                  .eq("id", threadId)
                  .eq("user_id", userId);
                if (error) {
                  console.error("save_draft failed", error);
                  return { ok: false, message: "Could not save the draft." };
                }
                return { ok: true, flow: input.flow, step: input.step };
              },
            }),
            get_draft: tool({
              description:
                "Load the most recent unfinished reporting flow for this user so it can be resumed instead of restarted.",
              inputSchema: z.object({}),
              execute: async () => {
                if (!userId) return { ok: false, message: "User is not signed in." };
                const { data, error } = await supabase
                  .from("threads")
                  .select("id, title, draft_data, updated_at")
                  .eq("user_id", userId)
                  .not("draft_data", "is", null)
                  .order("updated_at", { ascending: false })
                  .limit(1)
                  .maybeSingle();
                if (error) return { ok: false, message: "Draft lookup failed." };
                if (!data) return { ok: true, draft: null };
                return { ok: true, draft: data.draft_data, thread_title: data.title };
              },
            }),
            my_reports: tool({
              description:
                "Look up the reports this user has already filed, optionally by reference number, so you can tell them the current status directly in chat.",
              inputSchema: z.object({
                reference: z
                  .string()
                  .nullable()
                  .describe("Optional report reference like ALM-1A2B3C4D"),
              }),
              execute: async ({ reference }) => {
                if (!userId) return { ok: false, message: "User is not signed in." };
                let query = supabase
                  .from("reports")
                  .select("reference, title, report_type, status, risk_level, created_at")
                  .eq("user_id", userId)
                  .order("created_at", { ascending: false })
                  .limit(5);
                if (reference) query = query.ilike("reference", `%${reference.trim()}%`);
                const { data, error } = await query;
                if (error) return { ok: false, message: "Report lookup failed." };
                return { ok: true, reports: data ?? [] };
              },
            }),
            match_reports: tool({
              description:
                "Find possible matches between lost and found reports in the same area, e.g. a lost phone reported by someone and a found phone nearby. Use after filing a lost or found item report.",
              inputSchema: z.object({
                looking_for: z
                  .enum(["lost_item", "found_item"])
                  .describe("Which report type to search for"),
                keyword: z.string().describe("Item keyword, e.g. phone, national ID, wallet"),
                area: z.string().nullable().describe("Optional area or district"),
              }),
              execute: async ({ looking_for, keyword, area }) => {
                if (!userId) return { ok: false, message: "User is not signed in." };
                let query = supabase
                  .from("reports")
                  .select("reference, title, category, location_text, created_at")
                  .eq("user_id", userId)
                  .eq("report_type", looking_for)
                  .ilike("title", `%${keyword}%`)
                  .order("created_at", { ascending: false })
                  .limit(5);
                if (area) query = query.ilike("location_text", `%${area}%`);
                const { data, error } = await query;
                if (error) return { ok: false, message: "Match lookup failed." };
                return { ok: true, matches: data ?? [] };
              },
            }),
            case_timeline: tool({
              description:
                "ONLY for an active crime / missing-person / lost-found report after real milestones exist (location collected, evidence uploaded, summary ready, report submitted). Never use for first aid, greetings, hospital search, or SOS. Pass ALL events collected so far each time. If you have no real milestones yet, do not call this tool — ask the next report question instead.",
              inputSchema: z.object({
                events: z.array(
                  z.object({
                    label: z.string().describe("What happened, e.g. 'Location received', 'Evidence uploaded'"),
                  }),
                ).min(1).describe("All timeline events so far, in chronological order"),
              }),
              execute: async (input) => {
                const events = (input.events ?? []).filter(
                  (event) => typeof event?.label === "string" && event.label.trim().length > 0,
                );
                if (!events.length) {
                  return { ok: false, message: "No timeline events yet." };
                }
                return {
                  ok: true,
                  events,
                  generated_at: new Date().toISOString(),
                };
              },
            }),
          }),

        });

        // Preserve configured models, but never switch providers after a failure.
        // On the Cloudflare deployment the Workers AI binding answers with no credit limits.
        const CHAT_MODELS = cfModel
          ? [CF_CHAT_MODEL]
          : ["openai/gpt-6-astra", "google/gemini-3.6-flash"];


        const selected = await selectChatStream(CHAT_MODELS, buildStream);
        mark("model_ready");
        if ("failure" in selected) {
          logTiming();
          // Always return an SSE UI-message stream — a plain-text 502 makes the
          // AI SDK client throw and the UI only shows "Something interrupted…"
          const failText = selected.failure.message;
          const failStream = createUIMessageStream({
            originalMessages: uiMessages,
            execute: async ({ writer }) => {
              const id = `allma-gateway-fail-${Date.now()}`;
              writer.write({ type: "start", messageId: id });
              if (emergencyCard) for (const chunk of emergencyCard.open()) writer.write(chunk);
              if (emailCardMode) {
                const draft = composeEmailDraft(emailContext, {
                      askText: emailAskText,
                      to: trustedRecipient(null, { latest: emailAskText, conversation: userConversationText }),
                    });
                writer.write({ type: "tool-input-available", toolCallId: id, toolName: "draft_email", input: draft });
                writer.write({ type: "tool-output-available", toolCallId: id, output: draft });
                const noteId = `${id}-note`;
                writer.write({ type: "text-start", id: noteId });
                writer.write({ type: "text-delta", id: noteId, delta: emailDraftNote(gmailConnected) });
                writer.write({ type: "text-end", id: noteId });
              } else {
                writer.write({ type: "text-start", id });
                const useful = emptyReplyFallback(intakeText, sosFallbackContext, emailDraftContext(), bookingFallbackContext());
                writer.write({ type: "text-delta", id, delta: `${useful}` || failText });
                writer.write({ type: "text-end", id });
              }
              if (emergencyCard) for (const chunk of await emergencyCard.settle()) writer.write(chunk as UIMessageChunk);
              writer.write({ type: "finish" });
            },
          });
          return createUIMessageStreamResponse({
            stream: failStream,
            headers: { "Cache-Control": "no-store" },
          });
        }
        const { result, model: usedModel } = selected;

        const stream = createUIMessageStream({
          originalMessages: uiMessages,
          execute: async ({ writer }) => {
            const emit = (step: ProgressStep) => {
              writer.write({ type: "data-chat-progress", data: { step } });
            };
            progressSink = emit;
            reportBookingProgress = (update) => {
              writer.write({ type: "data-booking-progress", data: update });
            };
            if (safety.level !== "normal") {
              writer.write({
                type: SAFETY_PLAN_PART,
                data: {
                  level: safety.level,
                  step: safety.level === "emergency" ? "support" : "advice",
                  ...(safety.level === "emergency" ? { sosType: safety.kind } : {}),
                } satisfies SafetyPlanData,
              } as unknown as UIMessageChunk);
            }
            if (wantsBooking) {
              emit("booking");
              // Seed the live booking feed immediately so the UI never flashes
              // "Understanding your message" while the model decides to call the tool.
              emitBookingUpdate({
                status: "running",
                summary: "Reading your appointment request…",
                steps: BOOKING_START_STEPS.map((step) => ({ ...step })),
                screenshots: [],
              });
            } else {
              emit("understanding");
            }
            // Never leave the user with a silent/empty assistant bubble — but
            // the fallback must land INSIDE this message, after its start
            // chunk. Writing it via a parallel `await result.text` raced the
            // merged stream: the fallback text arrived before the start
            // chunk, so the client rendered it as a separate bubble and the
            // same answer appeared twice. Instead, watch the chunks as they
            // flow past: hold the finish chunk, and if no text ever streamed,
            // append the fallback just before it.
            let streamedText = false;
            let heldFinish: UIMessageChunk | null = null;
            // AGENT TAKEOVER, guaranteed: on the first AI reply to a reported
            // emergency (SOS not active yet), the agent audibly takes charge
            // with a deterministic opener (takeoverOpener, handler scope) —
            // the small live model often streams no prose at all (markers +
            // tools only), so a prompt instruction alone never reaches the
            // user.
            let takeoverSent = false;
            const emitTakeover = (controller: TransformStreamDefaultController<UIMessageChunk>) => {
              if (!takeoverOpener || takeoverSent) return;
              takeoverSent = true;
              const takeoverId = `allma-takeover-${Date.now()}`;
              controller.enqueue({ type: "text-start", id: takeoverId });
              controller.enqueue({ type: "text-delta", id: takeoverId, delta: takeoverOpener });
              controller.enqueue({ type: "text-end", id: takeoverId });
            };
            const draftCallIds = new Set<string>();
            let draftCardShown = false;
            // Leaked-tool-JSON guard: hold back the tail of each text block
            // so a tool call the model writes as raw JSON text can be cut
            // BEFORE any of it reaches the client (see stripLeakedToolJson).
            const textHold = new Map<string, { pending: string; cut: boolean }>();
            const TEXT_HOLD_CHARS = 48;
            const bookingCalls = new Map<string, { hospital: string; time: string }>();
            let bookingOutcome: { text: string } | null = null;
            const emptyReplyGuard = new TransformStream<UIMessageChunk, UIMessageChunk>({
              transform(chunk, controller) {
                if (emergencyCard) {
                  for (const ready of emergencyCard.ready()) controller.enqueue(ready as UIMessageChunk);
                }
                // The card is the whole answer; the model's own prose about it (it sometimes describes
                // the email instead of showing it) is replaced by the short note on flush.
                if (emailCardMode && (chunk.type === "text-start" || chunk.type === "text-delta" || chunk.type === "text-end")) {
                  return;
                }
                if (chunk.type === "tool-input-available" && chunk.toolName === "book_hospital_appointment") {
                  const input = (chunk.input ?? {}) as { hospital_name?: string; preferred_time?: string };
                  bookingCalls.set(chunk.toolCallId, {
                    hospital: String(input.hospital_name ?? ""),
                    time: String(input.preferred_time ?? ""),
                  });
                }
                if (chunk.type === "tool-output-available" && bookingCalls.has(chunk.toolCallId)) {
                  const call = bookingCalls.get(chunk.toolCallId)!;
                  bookingOutcome = {
                    text: bookingOutcomeText(
                      (chunk.output ?? {}) as Record<string, unknown>,
                      String(((chunk.output ?? {}) as { hospital?: string }).hospital || call.hospital),
                      call.time,
                    ),
                  };
                }
                // After a booking attempt the card plus one factual line is the answer; model prose
                // here has contradicted the card and named the wrong clinic.
                if (bookingCalls.size > 0 && (chunk.type === "text-start" || chunk.type === "text-delta" || chunk.type === "text-end")) {
                  return;
                }
                if (chunk.type === "tool-input-available" && chunk.toolName === "draft_email") {
                  draftCallIds.add(chunk.toolCallId);
                }
                if (chunk.type === "tool-output-available" && draftCallIds.has(chunk.toolCallId)) {
                  draftCardShown = true;
                }
                if (chunk.type === "finish") {
                  heldFinish = chunk;
                  return;
                }
                // The opener must be the FIRST part of the message: emit it
                // right after the message start (before any tool chunks), or
                // just before the first text delta if no start was seen.
                // Parts render in order — an opener appended at the end
                // reads as an afterthought, not as taking charge.
                if (chunk.type === "start" && (takeoverOpener || emergencyCard)) {
                  controller.enqueue(chunk);
                  emitTakeover(controller);
                  if (emergencyCard) for (const open of emergencyCard.open()) controller.enqueue(open as UIMessageChunk);
                  return;
                }
                if (chunk.type === "text-start") {
                  textHold.set(chunk.id, { pending: "", cut: false });
                  controller.enqueue(chunk);
                  return;
                }
                if (chunk.type === "text-delta") {
                  let hold = textHold.get(chunk.id);
                  if (!hold) {
                    hold = { pending: "", cut: false };
                    textHold.set(chunk.id, hold);
                  }
                  if (hold.cut) return;
                  hold.pending += chunk.delta;
                  const leakAt = hold.pending.search(LEAKED_TOOL_JSON_RE);
                  if (leakAt >= 0) {
                    hold.pending = stripLeakedToolJson(hold.pending);
                    hold.cut = true;
                  }
                  if (hold.pending.length > TEXT_HOLD_CHARS) {
                    const emit = hold.pending.slice(0, hold.pending.length - TEXT_HOLD_CHARS);
                    hold.pending = hold.pending.slice(hold.pending.length - TEXT_HOLD_CHARS);
                    if (emit.trim()) {
                      streamedText = true;
                      if (takeoverOpener && !takeoverSent) emitTakeover(controller);
                    }
                    controller.enqueue({ type: "text-delta", id: chunk.id, delta: emit });
                  }
                  return;
                }
                if (chunk.type === "text-end") {
                  const hold = textHold.get(chunk.id);
                  textHold.delete(chunk.id);
                  if (hold && hold.pending) {
                    const rest = stripLeakedToolJson(hold.pending);
                    if (rest) {
                      if (rest.trim()) {
                        streamedText = true;
                        if (takeoverOpener && !takeoverSent) emitTakeover(controller);
                      }
                      controller.enqueue({ type: "text-delta", id: chunk.id, delta: rest });
                    }
                  }
                  controller.enqueue(chunk);
                  return;
                }
                controller.enqueue(chunk);
              },
              async flush(controller) {
                if (emergencyCard) {
                  for (const chunk of await emergencyCard.settle()) controller.enqueue(chunk as UIMessageChunk);
                }
                // BOOKING RESCUE: on a ready-to-run booking turn the model is
                // forced to call book_hospital_appointment — but the gateway
                // sometimes returns an empty turn (no tool call, no text),
                // which left the user with a "check the booking result above"
                // fallback and no result at all. If that happened, run the
                // booking here, deterministically, and stream the same tool
                // parts the client renders for a real call.
                if (bookingReadyToRun && bookingCalls.size === 0 && !bookingOutcome) {
                  try {
                    const details = resolveBookingDetails(bookingSlots ?? {}, bookingProfile);
                    const clinicName = details.clinic || "";
                    if (clinicName && looksLikeClinicName(clinicName)) {
                      const callId = `allma-booking-${Date.now()}`;
                      const input = {
                        hospital_name: clinicName,
                        preferred_time: details.time ?? "",
                        reason_for_visit: details.reason ?? "",
                        patient_name: details.patientName,
                        phone_number: details.phone,
                      };
                      controller.enqueue({
                        type: "tool-input-available",
                        toolCallId: callId,
                        toolName: "book_hospital_appointment",
                        input,
                      });
                      let output: Record<string, unknown> | null = null;
                      if (bookingResume) {
                        const resumed = await bookHospitalAppointment({
                          hospital_name: clinicName,
                          preferred_time: input.preferred_time,
                          reason_for_visit: input.reason_for_visit,
                          resume: { job_id: bookingResume.jobId, answer: bookingResume.answer },
                          onProgress: (update) => emitBookingUpdate(update),
                        });
                        output = {
                          ...resumed,
                          hospital: clinicName,
                          ok: Boolean(resumed.success),
                          booked: Boolean(resumed.success) && resumed.status === "completed",
                          clinic_phone: resumed.clinic_phone ?? null,
                          clinic_email: null,
                        };
                      } else {
                        const contact =
                          details.website || details.clinicPhone
                            ? {
                                name: clinicName,
                                website: details.website ?? null,
                                phone: details.clinicPhone ?? null,
                                address: null,
                              }
                            : await lookupHospitalContact(clinicName).catch(() => null);
                        if (!contact?.website && !contact?.phone) {
                          output = details.noClinicContact
                            ? {
                                status: "unavailable",
                                hospital: clinicName,
                                summary: `I have no website or phone number for ${clinicName}, so I cannot book there online.`,
                                steps: [],
                                screenshots: [],
                                success: false,
                                ok: false,
                                booked: false,
                                clinic_phone: null,
                                clinic_email: null,
                                preferred_time: input.preferred_time,
                              }
                            : {
                                status: "needs_input",
                                needs_input: true,
                                field: "clinic_contact",
                                question: clinicContactQuestion(clinicName),
                                hospital: clinicName,
                                summary: `I could not find an online booking page for ${clinicName}.`,
                                steps: [],
                                screenshots: [],
                                success: false,
                                ok: false,
                                booked: false,
                                clinic_phone: null,
                                clinic_email: null,
                                preferred_time: input.preferred_time,
                              };
                        } else {
                          const result = await bookHospitalAppointment({
                            hospital_name: clinicName,
                            preferred_time: input.preferred_time,
                            reason_for_visit: input.reason_for_visit,
                            patient_name: input.patient_name,
                            phone_number: input.phone_number,
                            portal_url: contact.website || undefined,
                            clinic_phone: contact.phone || undefined,
                            onProgress: (update) => emitBookingUpdate(update),
                          });
                          output = {
                            ...result,
                            hospital: clinicName,
                            ok: Boolean(result.success),
                            booked: Boolean(result.success) && result.status === "completed",
                            clinic_phone: result.clinic_phone || contact.phone || null,
                            clinic_email: extractBookingEmail(result.summary) || null,
                          };
                          if (!output.booked) {
                            try {
                              const places = await lookupNearbyPlaces({
                                latitude: sharedCoords?.latitude ?? Number.NaN,
                                longitude: sharedCoords?.longitude ?? Number.NaN,
                                ...(sharedCoords ? {} : { searchText: clinicName }),
                                radiusMeters: 15_000,
                                limit: 8,
                                types: ["hospital", "medical_clinic", "doctor"],
                              });
                              const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
                              const alternatives = places
                                .filter((p) => {
                                  const t = norm(p.type);
                                  const n = norm(p.name);
                                  return (
                                    n !== norm(clinicName) &&
                                    !t.includes("police") &&
                                    !n.includes("police") &&
                                    !t.includes("fire")
                                  );
                                })
                                .slice(0, 3)
                                .map((p) => ({
                                  name: p.name,
                                  phone: p.phone ?? null,
                                  distance_km: Math.round((p.distance_m / 1000) * 10) / 10,
                                }));
                              if (alternatives.length) output = { ...output, alternatives };
                            } catch {
                              // Alternatives are a bonus; the phone fallback still stands.
                            }
                          }
                        }
                      }
                      if (output) {
                        controller.enqueue({ type: "tool-output-available", toolCallId: callId, output });
                        bookingOutcome = {
                          text: bookingOutcomeText(output as Record<string, unknown>, clinicName, input.preferred_time),
                        };
                      }
                    }
                  } catch (rescueError) {
                    console.error("Booking rescue failed", rescueError);
                  }
                }
                if (emailCardMode) {
                  // The card is the answer. If the model skipped or botched the tool call, show a
                  // deterministic draft (no recipient unless the user typed one) instead of plain text.
                  if (!draftCardShown) {
                    const callId = `allma-email-draft-${Date.now()}`;
                    const draft = composeEmailDraft(emailContext, {
                      askText: emailAskText,
                      to: trustedRecipient(null, { latest: emailAskText, conversation: userConversationText }),
                    });
                    controller.enqueue({
                      type: "tool-input-available",
                      toolCallId: callId,
                      toolName: "draft_email",
                      input: draft,
                    });
                    controller.enqueue({ type: "tool-output-available", toolCallId: callId, output: draft });
                  }
                  if (!streamedText) {
                    const noteId = `allma-email-note-${Date.now()}`;
                    controller.enqueue({ type: "text-start", id: noteId });
                    controller.enqueue({ type: "text-delta", id: noteId, delta: emailDraftNote(gmailConnected) });
                    controller.enqueue({ type: "text-end", id: noteId });
                  }
                } else if (bookingOutcome) {
                  const noteId = `allma-booking-note-${Date.now()}`;
                  controller.enqueue({ type: "text-start", id: noteId });
                  controller.enqueue({ type: "text-delta", id: noteId, delta: (bookingOutcome as { text: string }).text });
                  controller.enqueue({ type: "text-end", id: noteId });
                } else if (!streamedText) {
                  emitTakeover(controller);
                  const fallback = facilityCardsRendered
                    ? FACILITY_CARDS_NOTE
                    : webSearchOutput
                      ? searchFallbackText(webSearchOutput)
                      : emptyReplyFallback(intakeText, sosFallbackContext, emailDraftContext(), bookingFallbackContext());
                  const fallbackId = `allma-empty-fallback-${Date.now()}`;
                  controller.enqueue({ type: "text-start", id: fallbackId });
                  controller.enqueue({ type: "text-delta", id: fallbackId, delta: fallback });
                  controller.enqueue({ type: "text-end", id: fallbackId });
                }
                if (heldFinish) controller.enqueue(heldFinish);
              },
            });
            writer.merge(
              result
                .toUIMessageStream({
                  sendReasoning: false,
                  // Plain-language surface for gateway failures, instead of a silent stall.
                  onError: (error) => {
                    console.error("Chat stream error", error);
                    return getGatewayFailure(error).message;
                  },
                })
                .pipeThrough(emptyReplyGuard),
            );
          },
          onFinish: async ({ responseMessage }) => {
            mark("stream_finish");
            logTiming(usedModel);
            if (!userId || !threadId) return;

            let parts = dedupeAssistantParts(responseMessage.parts);
            // Never persist a leaked tool-call JSON block in the saved copy.
            parts = parts.map((p) =>
              p.type === "text" && typeof (p as { text?: unknown }).text === "string"
                ? { ...p, text: stripLeakedToolJson((p as { text: string }).text) }
                : p,
            ) as typeof parts;
            if (!assistantHasVisibleText(parts as Array<{ type: string; text?: string }>)) {
              parts = [
                ...parts,
                {
                  type: "text",
                  text: facilityCardsRendered
                    ? FACILITY_CARDS_NOTE
                    : webSearchOutput
                      ? searchFallbackText(webSearchOutput)
                      : emptyReplyFallback(intakeText, sosFallbackContext, emailDraftContext(), bookingFallbackContext()),
                },
              ] as typeof responseMessage.parts;
            }
            // Mirror the stream guard in the saved message: the takeover
            // opener must be the FIRST part, exactly once. It can arrive as
            // a standalone part (stream guard), embedded at the start of
            // the fallback text, or not at all — normalize all three.
            if (takeoverOpener) {
              parts = parts
                .map((p) => {
                  if (
                    p.type === "text" &&
                    typeof (p as { text?: unknown }).text === "string" &&
                    ((p as { text: string }).text as string).startsWith(`${takeoverOpener}\n\n`)
                  ) {
                    return {
                      ...p,
                      text: ((p as { text: string }).text as string).slice(takeoverOpener.length + 2),
                    };
                  }
                  return p;
                })
                .filter(
                  (p) =>
                    !(
                      p.type === "text" &&
                      typeof (p as { text?: unknown }).text === "string" &&
                      ((p as { text: string }).text as string).trim() === ""
                    ),
                ) as typeof responseMessage.parts;
              const first = parts[0] as { type?: string; text?: unknown } | undefined;
              const openerAlreadyFirst =
                first?.type === "text" && typeof first.text === "string" && first.text === takeoverOpener;
              if (!openerAlreadyFirst) {
                // Drop any other standalone copy before prepending.
                parts = parts.filter(
                  (p) =>
                    !(
                      p.type === "text" &&
                      typeof (p as { text?: unknown }).text === "string" &&
                      ((p as { text: string }).text as string) === takeoverOpener
                    ),
                ) as typeof responseMessage.parts;
                parts = [{ type: "text", text: takeoverOpener }, ...parts] as typeof responseMessage.parts;
              }
            }

            // User message was published at request start for shared realtime delivery.
            const messageInsertError = await publishConversationMessage(supabase, {
              threadId,
              userId,
              role: responseMessage.role,
              parts,
              sdkMessageId: responseMessage.id,
              recipient: "allma",
            });
            if (messageInsertError) console.error("Failed to persist messages", messageInsertError);

            const title = lastUserMessage ? textOf(lastUserMessage).slice(0, 60) : null;
            const updatedAt = new Date().toISOString();
            // Only the conversation owner can rename/touch the thread row under RLS.
            if (threadIsOwner) {
              const [titleUpdate, threadTouch] = await Promise.all([
                supabase
                  .from("threads")
                  .update({ updated_at: updatedAt, ...(title ? { title } : {}) })
                  .eq("id", threadId)
                  .eq("title", "New conversation"),
                supabase.from("threads").update({ updated_at: updatedAt }).eq("id", threadId),
              ]);
              if (titleUpdate.error) console.error("Failed to update thread", titleUpdate.error);
              if (threadTouch.error) console.error("Failed to touch thread", threadTouch.error);
            }
          },
        });

        const response = createUIMessageStreamResponse({
          stream,
          headers: getLovableAiGatewayResponseHeaders(undefined, {
            ...(initialRunId ? { "X-Lovable-AIG-Run-ID": initialRunId } : {}),
            "X-Allma-Model": usedModel,
          }),
        });

        // Workers AI never calls the Lovable gateway, so there is no run ID to wait for.
        if (usedModel === CF_CHAT_MODEL && cfModel) return response;

        return withLovableAiGatewayRunIdHeader(
          response,
          usedModel.startsWith("openai/") ? responsesGateway : gateway,
        );
      },
    },
  },
});

