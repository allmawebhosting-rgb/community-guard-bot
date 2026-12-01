const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const firstSeen = new Map<string, number>();

/** Same clock as the user message bubbles, so AI replies match them. */
export function formatClock(date: Date): string {
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/**
 * Chat history label. Today includes the time; older rows stay short so a
 * list of "Safety conversation" titles can still be told apart.
 */
export function formatChatListTime(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days <= 0) return `Today ${formatClock(date)}`;
  if (days === 1) return "Yesterday";
  const label = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return date.getFullYear() === now.getFullYear() ? label : `${label} ${date.getFullYear()}`;
}

export function compareChatsNewestFirst<T extends { updated_at: string }>(
  left: T,
  right: T,
): number {
  return new Date(right.updated_at).getTime() - new Date(left.updated_at).getTime();
}

/** Stable bubble time. A live message without createdAt keeps the first time it was shown. */
export function messageTimeLabel(
  id: string,
  createdAt?: string | Date | null,
  now = Date.now(),
): string {
  const parsed = createdAt == null || createdAt === "" ? Number.NaN : new Date(createdAt).getTime();
  let ms = parsed;
  if (!Number.isFinite(ms)) {
    const cached = firstSeen.get(id);
    if (cached != null) ms = cached;
    else {
      ms = now;
      firstSeen.set(id, ms);
    }
  }
  return formatClock(new Date(ms));
}

export function resetMessageTimesForTests() {
  firstSeen.clear();
}
