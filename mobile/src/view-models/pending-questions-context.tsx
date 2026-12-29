import { pendingQuestionService, type EnqueueInput } from "@/services";
import { type PendingQuestionRow } from "@/utils/pending-questions";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAppSession } from "./app-session-context";
import { useNetwork } from "./network-context";

interface PendingQuestionsContextValue {
  /** Questions asked offline by the signed-in user, in every state. */
  rows: PendingQuestionRow[];
  enqueue: (input: EnqueueInput) => Promise<PendingQuestionRow | null>;
  cancel: (id: string) => Promise<boolean>;
  retry: (id: string) => Promise<boolean>;
}

const PendingQuestionsContext = createContext<PendingQuestionsContextValue>({
  rows: [],
  enqueue: async () => null,
  cancel: async () => false,
  retry: async () => false,
});

/**
 * Runs the queue of questions asked offline (#289): loads it at sign-in (a question left "sending" by a kill goes back
 * to the queue), sends it whenever the network state is online, and stops at sign-out.
 */
export function PendingQuestionsProvider({ children }: { children: ReactNode }) {
  const { user, isAuthenticated, isReady } = useAppSession();
  const { status } = useNetwork();
  const userId = isReady && isAuthenticated ? (user?.id ?? null) : null;
  const [state, setState] = useState<{ userId: string | null; rows: PendingQuestionRow[]; started: boolean }>({
    userId: null,
    rows: [],
    started: false,
  });

  useEffect(() => {
    if (!userId) {
      pendingQuestionService.stop();
      return;
    }
    let active = true;
    const unsubscribe = pendingQuestionService.subscribe((ownerId, rows) => {
      if (active && ownerId === userId) setState((prev) => ({ ...prev, userId, rows }));
    });
    void pendingQuestionService
      .start(userId)
      .then(() => pendingQuestionService.list(userId))
      .then((rows) => {
        if (active) setState({ userId, rows, started: true });
      })
      .catch(() => {
        if (active) setState({ userId, rows: [], started: true });
      });
    return () => {
      active = false;
      unsubscribe();
      pendingQuestionService.stop();
      setState({ userId: null, rows: [], started: false });
    };
  }, [userId]);

  // The network is back (or the app started online): send what is waiting.
  useEffect(() => {
    if (userId && state.started && state.userId === userId && status === "online") {
      void pendingQuestionService.process(userId);
    }
  }, [userId, state.started, state.userId, status]);

  const userIdRef = useRef(userId);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  const enqueue = useCallback(async (input: EnqueueInput) => {
    const owner = userIdRef.current;
    if (!owner) return null;
    const row = await pendingQuestionService.enqueue(owner, input);
    return row;
  }, []);
  const cancel = useCallback(async (id: string) => {
    const owner = userIdRef.current;
    return owner ? pendingQuestionService.cancel(owner, id) : false;
  }, []);
  const retry = useCallback(async (id: string) => {
    const owner = userIdRef.current;
    if (!owner) return false;
    const done = await pendingQuestionService.retry(owner, id);
    if (done) void pendingQuestionService.process(owner);
    return done;
  }, []);

  const value = useMemo<PendingQuestionsContextValue>(
    () => ({ rows: state.userId === userId ? state.rows : [], enqueue, cancel, retry }),
    [state.userId, state.rows, userId, enqueue, cancel, retry],
  );

  return <PendingQuestionsContext.Provider value={value}>{children}</PendingQuestionsContext.Provider>;
}

export function usePendingQuestions(): PendingQuestionsContextValue {
  return useContext(PendingQuestionsContext);
}

/** Calls `listener` for each question the API accepts, e.g. to reload the conversation it belongs to. */
export function useOnQuestionSent(listener: (row: PendingQuestionRow) => void): void {
  const ref = useRef(listener);
  useEffect(() => {
    ref.current = listener;
  }, [listener]);
  useEffect(() => pendingQuestionService.onSent((row) => ref.current(row)), []);
}
