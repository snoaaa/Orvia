import { shouldClearSharedFile, type SharedPdfFile } from "@/utils/shared-pdf";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

/** How an import of a shared file ended, see `shouldClearSharedFile`. */
export type SharedImportOutcome = Parameters<typeof shouldClearSharedFile>[0];

interface SharedPdfContextValue {
  /** A shared PDF waiting for the documents screen to import it. */
  pendingFile: SharedPdfFile | null;
  /** Called by the share receiver once the file passed the checks. */
  offer: (file: SharedPdfFile) => void;
  /** The documents screen takes the file to import it; it is then no longer pending. */
  take: () => SharedPdfFile | null;
  /** The import ended: the shared copy is deleted unless a retry can still need it. */
  finish: (outcome: SharedImportOutcome) => void;
  /** The receiver registers how to delete the shared copies (`clearSharedPayloads` of `expo-sharing`). */
  registerClearer: (clearer: (() => void) | null) => void;
}

const NOOP_CONTEXT: SharedPdfContextValue = {
  pendingFile: null,
  offer: () => {},
  take: () => null,
  finish: () => {},
  registerClearer: () => {},
};

const SharedPdfContext = createContext<SharedPdfContextValue>(NOOP_CONTEXT);

/**
 * Holds a PDF shared from another app (#136, Android) between the share receiver and the documents screen, which
 * runs the import. On iOS and web nothing is ever offered.
 */
export function SharedPdfProvider({ children }: { children: ReactNode }) {
  const [pendingFile, setPendingFile] = useState<SharedPdfFile | null>(null);
  const pendingRef = useRef<SharedPdfFile | null>(null);
  const clearerRef = useRef<(() => void) | null>(null);

  const offer = useCallback((file: SharedPdfFile) => {
    pendingRef.current = file;
    setPendingFile(file);
  }, []);

  const take = useCallback(() => {
    const file = pendingRef.current;
    pendingRef.current = null;
    setPendingFile(null);
    return file;
  }, []);

  const finish = useCallback((outcome: SharedImportOutcome) => {
    if (shouldClearSharedFile(outcome)) clearerRef.current?.();
  }, []);

  const registerClearer = useCallback((clearer: (() => void) | null) => {
    clearerRef.current = clearer;
  }, []);

  const value = useMemo(
    () => ({ pendingFile, offer, take, finish, registerClearer }),
    [pendingFile, offer, take, finish, registerClearer],
  );
  return <SharedPdfContext.Provider value={value}>{children}</SharedPdfContext.Provider>;
}

export function useSharedPdf(): SharedPdfContextValue {
  return useContext(SharedPdfContext);
}
