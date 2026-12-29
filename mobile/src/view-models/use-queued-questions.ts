import type { ChatMessage } from "@/components/chat/types";
import type { Space } from "@/models/space";
import { buildAllSpacesFilter } from "@/utils/chat-helpers";
import {
  canCancelQuestion,
  visibleQuestions,
  type PendingQuestionRow,
} from "@/utils/pending-questions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOnQuestionSent, usePendingQuestions } from "./pending-questions-context";

const EMPTY_DRAFT_IDS: ReadonlySet<string> = new Set();

/**
 * Questions asked offline, as the chat shows them (#289): a user message with a "waiting" mark, a cancel action and,
 * once the API accepted the question, a reload of the conversation so the real answer appears.
 */
export function useQueuedQuestions(options: {
  conversationId: string | null;
  spaces: Space[];
  /** Incremented when the screen clears a blank draft chat (e.g. New Chat), detaching old blank-chat drafts. */
  draftResetKey?: number;
  /** Called when a question of the open chat was accepted by the API; `conversationId` is where it ended up. */
  onSentInOpenChat: (conversationId: string) => void;
}) {
  const { conversationId, spaces, draftResetKey = 0, onSentInOpenChat } = options;
  const { rows, enqueue, cancel, retry } = usePendingQuestions();
  const [drafts, setDrafts] = useState<{ key: number; ids: ReadonlySet<string> }>({
    key: draftResetKey,
    ids: EMPTY_DRAFT_IDS,
  });
  const draftIds = drafts.key === draftResetKey ? drafts.ids : EMPTY_DRAFT_IDS;

  const messages = useMemo<ChatMessage[]>(
    () =>
      visibleQuestions(rows, conversationId, draftIds).map((row) => ({
        id: `queued-${row.id}`,
        role: "user" as const,
        content: row.question,
        status: "done" as const,
        spaceName: row.spaceName,
        queue: {
          id: row.id,
          state: row.state as "queued" | "sending" | "failed",
          errorCode: row.lastError,
          canCancel: canCancelQuestion(row),
        },
      })),
    [rows, conversationId, draftIds],
  );

  const watched = useRef({ conversationId, draftIds });
  useEffect(() => {
    watched.current = { conversationId, draftIds };
  }, [conversationId, draftIds]);
  const onSentRef = useRef(onSentInOpenChat);
  useEffect(() => {
    onSentRef.current = onSentInOpenChat;
  }, [onSentInOpenChat]);

  useOnQuestionSent((row: PendingQuestionRow) => {
    const { conversationId: openId, draftIds: drafts } = watched.current;
    const isOpen = row.conversationId !== null && row.conversationId === openId;
    const fromThisScreen = openId === null && drafts.has(row.id);
    if (row.conversationId && (isOpen || fromThisScreen)) onSentRef.current(row.conversationId);
  });

  /** Stores the question. Returns false when there is nowhere to ask it (no conversation and no space). */
  const queueQuestion = useCallback(
    async (input: { question: string; spaceId: string | null; conversationId: string | null }): Promise<boolean> => {
      const target = input.spaceId ?? spaces[0]?.id ?? null;
      if (!input.conversationId && !target) return false;
      const row = await enqueue({
        conversationId: input.conversationId,
        spaceId: target,
        spaceName: spaces.find((s) => s.id === (input.spaceId ?? target))?.name ?? null,
        spaceIds: buildAllSpacesFilter(input.spaceId, spaces.map((s) => s.id)) ?? [],
        question: input.question,
      });
      if (!row) return false;
      if (!input.conversationId) {
        setDrafts((prev) => {
          const next = new Set(prev.key === draftResetKey ? prev.ids : undefined);
          next.add(row.id);
          return { key: draftResetKey, ids: next };
        });
      }
      return true;
    },
    [draftResetKey, enqueue, spaces],
  );

  const onCancelQueued = useCallback((queueId: string) => void cancel(queueId), [cancel]);
  const onRetryQueued = useCallback((queueId: string) => void retry(queueId), [retry]);

  return { messages, queueQuestion, onCancelQueued, onRetryQueued };
}
