import type { MessageGenerationStatus } from "@/models/chat";

export const QUESTION_MAX_LENGTH = 4000;
export const QUESTION_MAX_SPACES = 10;
export const CONVERSATION_TITLE_MAX_LENGTH = 191;

const LEGACY_TEMPLATE_SEED_CHATS: Readonly<Record<string, string>> = {
  "1": "Expo Job offer",
  "2": "Existing tools for iOS app tech stack detection",
  "3": "Headless iOS simulator gateway for concurrent testing",
  "4": "Top three.js projects",
  "5": "Austin magician review",
  "6": "Expo agent GitHub bot description",
  "7": "Building an iMessage bot with Claude",
  "8": "Conditional HMR disabling in web frameworks",
  "10": "Optimizing parallel git config queries",
  "11": "Choosing between Tailwind and StyleX",
  "12": "Structuring messages and timelines",
  "13": "SVG morphing animation between shapes",
  "14": "Expo navigation patterns",
  "15": "Debugging Expo CLI",
};

export type ChatServiceErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "validation"
  | "network"
  | "timeout"
  | "aborted"
  | "generation_failed"
  | "server";

export class ChatServiceError extends Error {
  readonly code: ChatServiceErrorCode;
  readonly status?: number;
  readonly serverCode?: string | null;

  constructor(
    code: ChatServiceErrorCode,
    message: string,
    opts: { status?: number; serverCode?: string | null } = {},
  ) {
    super(message);
    this.name = "ChatServiceError";
    this.code = code;
    this.status = opts.status;
    this.serverCode = opts.serverCode;
  }
}

interface ApiErrorLike {
  name: string;
  message: string;
  status: number;
  isNetworkError?: boolean;
  code?: string;
}

function isApiErrorLike(err: unknown): err is ApiErrorLike {
  return (
    err instanceof Error &&
    err.name === "ApiError" &&
    "status" in err &&
    typeof (err as { status: unknown }).status === "number"
  );
}

export function mapChatApiError(err: unknown): ChatServiceError {
  if (err instanceof ChatServiceError) return err;
  if (isApiErrorLike(err)) {
    if (err.code === "ABORTED") {
      return new ChatServiceError("aborted", err.message, { serverCode: err.code });
    }
    if (err.code === "TIMEOUT") {
      return new ChatServiceError("timeout", err.message, { serverCode: err.code });
    }
    if (err.isNetworkError || err.status === 0) {
      return new ChatServiceError("network", err.message, { serverCode: err.code });
    }
    if (err.status === 401) {
      return new ChatServiceError("unauthorized", err.message, {
        status: 401,
        serverCode: err.code,
      });
    }
    if (err.status === 403) {
      return new ChatServiceError("forbidden", err.message, {
        status: 403,
        serverCode: err.code,
      });
    }
    if (err.status === 404) {
      return new ChatServiceError("not_found", err.message, {
        status: 404,
        serverCode: err.code,
      });
    }
    if (err.status === 400 || err.status === 422) {
      return new ChatServiceError("validation", err.message, {
        status: err.status,
        serverCode: err.code,
      });
    }
    return new ChatServiceError("server", err.message, {
      status: err.status,
      serverCode: err.code,
    });
  }
  if (err instanceof Error && err.name === "AbortError") {
    return new ChatServiceError("aborted", err.message);
  }
  if (err instanceof Error) {
    return new ChatServiceError("server", err.message);
  }
  return new ChatServiceError("server", "Unexpected chat error");
}

export function normalizeQuestionInput(question: string): string {
  return question.trim().slice(0, QUESTION_MAX_LENGTH);
}

export function normalizeSpaceIds(spaceIds?: string[]): string[] | undefined {
  if (!spaceIds || spaceIds.length === 0) return undefined;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of spaceIds) {
    const normalized = raw.trim().toLowerCase();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
      if (unique.length >= QUESTION_MAX_SPACES) break;
    }
  }
  return unique.length > 0 ? unique : undefined;
}

export function buildAllSpacesFilter(
  selectedSpaceId: string | null,
  availableSpaceIds: string[],
): string[] | undefined {
  if (selectedSpaceId) {
    return normalizeSpaceIds([selectedSpaceId]);
  }
  if (availableSpaceIds.length > 1) {
    return normalizeSpaceIds(availableSpaceIds);
  }
  return undefined;
}

export function isTerminalGenerationStatus(status: MessageGenerationStatus): boolean {
  return status === "done" || status === "failed";
}

export function normalizeConversationTitle(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CONVERSATION_TITLE_MAX_LENGTH);
}

/**
 * Identifies the starter template's hardcoded dummy conversations so legacy
 * persisted entries never leak into Orvia conversation history.
 */
export function isLegacyTemplateSeedChat(item: {
  id?: string | null;
  title?: string | null;
}): boolean {
  const id = item.id?.trim();
  const title = item.title?.trim();
  if (!id || !title) return false;
  return LEGACY_TEMPLATE_SEED_CHATS[id] === title;
}

export function stripLegacySeedChats<
  T extends { id?: string | null; title?: string | null },
>(items: readonly T[]): { cleaned: T[]; removedAny: boolean } {
  const cleaned = items.filter((item) => !isLegacyTemplateSeedChat(item));
  return {
    cleaned,
    removedAny: cleaned.length !== items.length,
  };
}
