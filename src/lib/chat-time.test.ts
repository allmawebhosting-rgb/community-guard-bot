import { describe, expect, it } from "vitest";
import {
  compareChatsNewestFirst,
  formatChatListTime,
  formatClock,
  messageTimeLabel,
  resetMessageTimesForTests,
} from "./chat-time";

const NOW = new Date(2026, 11, 1, 21, 22, 0);

describe("formatChatListTime", () => {
  it("labels today with the same clock as a message bubble", () => {
    const when = new Date(2026, 11, 1, 21, 22, 0);
    expect(formatChatListTime(when.toISOString(), NOW)).toBe(`Today ${formatClock(when)}`);
  });

  it("labels yesterday and an older day", () => {
    expect(formatChatListTime(new Date(2026, 10, 30, 9, 5).toISOString(), NOW)).toBe("Yesterday");
    expect(formatChatListTime(new Date(2026, 10, 28, 16, 0).toISOString(), NOW)).toBe("28 Nov");
    expect(formatChatListTime(new Date(2025, 10, 28, 16, 0).toISOString(), NOW)).toBe(
      "28 Nov 2025",
    );
  });

  it("sorts chats newest first", () => {
    const chats = [
      { id: "old", updated_at: "2026-11-28T10:00:00.000Z" },
      { id: "new", updated_at: "2026-12-01T18:22:00.000Z" },
      { id: "mid", updated_at: "2026-11-30T08:00:00.000Z" },
    ].sort(compareChatsNewestFirst);
    expect(chats.map((chat) => chat.id)).toEqual(["new", "mid", "old"]);
  });
});

describe("messageTimeLabel", () => {
  it("uses createdAt and keeps a live message on the first time it was shown", () => {
    resetMessageTimesForTests();
    const created = new Date(2026, 11, 1, 21, 22, 0);
    expect(messageTimeLabel("saved", created.toISOString())).toBe(formatClock(created));
    const first = messageTimeLabel("live", null, created.getTime());
    const later = messageTimeLabel("live", null, created.getTime() + 60_000);
    expect(later).toBe(first);
  });
});
