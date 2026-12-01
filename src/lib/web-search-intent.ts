/**
 * Decides when a chat message needs live internet information (news, opening hours, advisories,
 * external facts). Emergencies, nearby-help, booking, email and reporting have their own paths
 * and never go to web search.
 */

const EXPLICIT = /\b(google|search (the )?(web|internet|online)|search (for|up)|look(?:ing)? (it |this |that )?up|look up|check online|find out|on the internet)\b/i;

const REALTIME =
  /\b(latest|breaking|news|headlines?|today'?s|tonight|this (week|weekend|month)|right now|currently|current|recent(ly)?|update[sd]?|what'?s happening|just happened)\b/i;

const FACTS =
  /\b(opening hours|opening times|working hours|visiting hours|open (now|today|on (sunday|monday|tuesday|wednesday|thursday|friday|saturday))|closing time|what time (does|do|is)|is .{2,60} open|official (advisory|statement|guidance|announcement)|travel advis(ory|ories)|health advis(ory|ories)|outbreak|vaccination (schedule|requirements?)|weather|forecast|exchange rate|price of|how much (is|does|do)|who is the|when (is|was|does|did)|where (can i|do i) (get|find|buy|apply|register)|requirements? (for|to)|how (do|can) i (apply|register|renew|get a))\b/i;

const NOT_SEARCH =
  /\b(nearest|nearby|near me|closest|around me)\b|\b(book|appointment)\b|\b(write|draft|compose|send)\b.{0,30}\be-?mail\b|\b(sos|i need help|help me|someone (is|was)|bleeding|unconscious|not breathing|choking|overdose|attack(ed)?|assault|robbed|kidnap|on fire|accident|report (a|an|the)|file a report|first aid)\b/i;

export function wantsWebSearch(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length < 6 || t.length > 400) return false;
  if (NOT_SEARCH.test(t)) return false;
  return EXPLICIT.test(t) || REALTIME.test(t) || FACTS.test(t);
}

const LEAD_IN =
  /^(?:(?:please|pls|can you|could you|would you|will you|kindly|hey|hi|allma)[ ,]+)*(?:(?:go )?(?:and )?(?:search|google|look up|look for|find out|check)(?: (?:google|the web|the internet|online))?(?: for| about| up)?[ :,]+)/i;

/** Turns a chat message into a compact search query. */
export function buildSearchQuery(text: string): string {
  let q = text.replace(/\s+/g, " ").trim();
  q = q.replace(LEAD_IN, "");
  q = q.replace(/\b(on google|on the web|on the internet|online)\b[ ?.!]*$/i, "");
  q = q.replace(/[?!.]+$/g, "").trim();
  return (q || text.trim()).slice(0, 200);
}

export type WebSearchToolOutput = {
  ok?: boolean;
  answer?: string | null;
  results?: Array<{ title?: string; snippet?: string; source?: string }>;
  images?: Array<{ title?: string; imageUrl?: string; link?: string }>;
};

/** Turns a raw search snippet into one plain sentence: trim, capitalise, end with a full stop. */
function asSentence(snippet: string): string {
  let s = snippet.replace(/\s+/g, " ").trim();
  s = s.replace(/(?:\.\.\.|…)\s*$/u, "").trim();
  s = s.replace(/[\s,;:–—-]+$/u, "").trim();
  if (!s) return "";
  s = s.charAt(0).toUpperCase() + s.slice(1);
  if (!/[.!?]["')\]]?$/.test(s)) s += ".";
  return s;
}

/** Rough near-duplicate check: two snippets sharing most of their words. */
function nearDuplicate(a: string, b: string): boolean {
  const words = (value: string) =>
    new Set(
      value
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 2),
    );
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  return shared / Math.min(wa.size, wb.size) > 0.6;
}

/** Plain reply used when the model returns no words after a search. */
export function searchFallbackText(output: WebSearchToolOutput | null): string {
  if (!output || output.ok === false) {
    return "I could not reach live search just now, so I will not guess. Please try again in a moment, or check the official source directly for anything time-sensitive.";
  }
  // The search answer already stands on its own; the source rows under the
  // message name the sources, so no attribution line is added to the text.
  const lead = output.answer?.trim();
  if (lead) return lead;
  const snippets = (output.results ?? [])
    .map((item) => item.snippet?.trim() ?? "")
    .filter(Boolean)
    // Never compose the reply from a browser error page, a cookie/JS wall
    // or a widget text dump that slipped through as a "result".
    .filter(
      (snippet) =>
        !/no information is available for this page|quickly find what you'?re looking for on the internet|please enable javascript|enable javascript to (view|continue)|javascript is (disabled|required)|--{3,}/i.test(
          snippet,
        ) && !/^advertisement\b/i.test(snippet),
    )
    .slice(0, 2);
  if (!snippets.length) {
    return "I searched but did not find anything reliable on that. Try rephrasing, or check the official source directly.";
  }
  const first = asSentence(snippets[0]);
  const second =
    snippets[1] && !nearDuplicate(snippets[0], snippets[1]) ? asSentence(snippets[1]) : "";
  return [first, second].filter(Boolean).join(" ");
}
