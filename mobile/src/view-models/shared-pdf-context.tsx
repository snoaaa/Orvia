import { shouldClearSharedFile, type SharedPdfFile } from "@/utils/shared-pdf";
import { deleteStagedSharedPdf } from "@/utils/shared-pdf-cache";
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

/** How an import of a shared file ended, see `shouldClearSharedFile`. */
export type SharedImportOutcome = Parameters<typeof shouldClearSharedFile>[0];

interface SharedPdfContextValue {
  /** A shared PDF waiting for the documents screen to import it. */
  pendingFile: SharedPdfFile | null;
  /** Called by the share receiver once the file passed the checks and was staged. */
  offer: (file: SharedPdfFile) => void;
  /** The documents screen takes the file to import it; it is then no longer pending. */
  take: () => SharedPdfFile | null;
  /** The import ended: deletes the staged copy unless a retry can still need it. */
  finish: (outcome: SharedImportOutcome, fileUri?: string) => void;
}

const NOOP_CONTEXT: SharedPdfContextValue = {
  pendingFile: null,
  offer: () => {},
  take: () => null,
  finish: () => {},
};

const SharedPdfContext = createContext<SharedPdfContextValue>(NOOP_CONTEXT);

/**
 * Holds a PDF shared from another app (#136, Android) between the share receiver and the documents screen, which
 * runs the import. On iOS and web nothing is ever offered.
 */
export function SharedPdfProvider({ children }: { children: ReactNode }) {
  const { isReady, isAuthenticated } = useAppSession();
  const [pendingFile, setPendingFile] = useState<SharedPdfFile | null>(null);
  const pendingRef = useRef<SharedPdfFile | null>(null);

  const offer = useCallback((file: SharedPdfFile) => {
    const previous = pendingRef.current;
    if (previous && previous.uri !== file.uri) {
      deleteStagedSharedPdf(previous.uri);
    }
    pendingRef.current = file;
    setPendingFile(file);
  }, []);

  const take = useCallback(() => {
    const file = pendingRef.current;
    pendingRef.current = null;
    setPendingFile(null);
    return file;
  }, []);

  const finish = useCallback((outcome: SharedImportOutcome, fileUri?: string) => {
    if (shouldClearSharedFile(outcome)) {
      deleteStagedSharedPdf(fileUri);
    }
  }, []);

  // Drop any unconsumed shared file if the user signs out so it never leaks to another account.
  useEffect(() => {
    if (!isReady || isAuthenticated) return;
    const stale = pendingRef.current;
    if (stale) {
      pendingRef.current = null;
      setPendingFile(null);
      deleteStagedSharedPdf(stale.uri);
    }
  }, [isReady, isAuthenticated]);

  const value = useMemo(
    () => ({ pendingFile, offer, take, finish }),
    [pendingFile, offer, take, finish],
  );
  return <SharedPdfContext.Provider value={value}>{children}</SharedPdfContext.Provider>;
}

export function useSharedPdf(): SharedPdfContextValue {
  return useContext(SharedPdfContext);
}
