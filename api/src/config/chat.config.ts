export interface ChatConfig {
  /** Questions a user may send per minute; null = no limit. */
  questionsPerMinute: number | null;
  /** Other chat requests (history, polling an answer, reports...) a user may send per minute; null = no limit. */
  requestsPerMinute: number | null;
}

function parseLimit(raw: string | undefined, fallback: number): number | null {
  const value = raw?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === '0' || value === 'unlimited') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const chatConfig = (): { chat: ChatConfig } => ({
  chat: {
    questionsPerMinute: parseLimit(process.env.CHAT_QUESTIONS_PER_MINUTE, 20),
    // The apps poll a pending answer about once a second.
    requestsPerMinute: parseLimit(process.env.CHAT_REQUESTS_PER_MINUTE, 240),
  },
});
