import { useI18n } from "@/i18n";
import { PERMISSIONS } from "@/utils/permissions";
import {
  decideSharedFile,
  firstSharedFile,
  validateSharedFile,
  type SharedFileCandidate,
} from "@/utils/shared-pdf";
import {
  deleteStagedSharedPdf,
  inspectAndStageSharedPdf,
  sweepOrphanedSharedPdfs,
} from "@/utils/shared-pdf-cache";
import { useAppSession } from "@/view-models/app-session-context";
import { useSharedPdf } from "@/view-models/shared-pdf-context";
import { usePathname, useRouter } from "expo-router";
import { useIncomingShare, type ResolvedSharePayload } from "expo-sharing";
import { useEffect, useRef } from "react";
import { Alert } from "react-native";

const EMPTY_CANDIDATE: SharedFileCandidate = {
  uri: null,
  name: null,
  mimeType: null,
  size: null,
};

function toCandidate(payload: ResolvedSharePayload): SharedFileCandidate | null {
  if (!payload.contentUri) return null;
  if (payload.shareType === "text" || payload.shareType === "url") return null;
  if (!/^file:/i.test(payload.contentUri)) return null;
  return {
    uri: payload.contentUri,
    name: payload.originalName,
    mimeType: payload.contentMimeType ?? payload.mimeType ?? null,
    size: payload.contentSize,
  };
}

/**
 * Receives a PDF shared from another app's share menu (#136, Android only, mounted by the native layout).
 * `expo-sharing` copies the file to its cache; this checks permissions, file type/size/magic-bytes, stages a copy
 * into Orvia's own cache (`clearSharedPayloads` runs immediately so re-sharing the same file later always works),
 * waits for session & sign-in if needed, and hands the file to the documents screen.
 */
export function ShareReceiver() {
  const { translations } = useI18n();
  const router = useRouter();
  const pathname = usePathname();
  const { isReady, isAuthenticated, hasPermission } = useAppSession();
  const { offer } = useSharedPdf();
  const { resolvedSharedPayloads, clearSharedPayloads, isResolving, error } = useIncomingShare();
  const handledUriRef = useRef<string | null>(null);
  const stagingUriRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const t = translations.documents.import;
  const canManage = hasPermission(PERMISSIONS.DOCUMENTS_MANAGE);
  const isOnLogin = pathname === "/login";

  const tRef = useRef(t);
  const pathnameRef = useRef(pathname);
  const sessionRef = useRef({ isAuthenticated, canManage });
  useEffect(() => {
    tRef.current = t;
    pathnameRef.current = pathname;
    sessionRef.current = { isAuthenticated, canManage };
  });

  useEffect(() => {
    mountedRef.current = true;
    sweepOrphanedSharedPdfs();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (isResolving || !isReady) return;
    if (error) {
      // The file could not be read (access revoked, app killed the transfer): nothing to keep.
      Alert.alert(tRef.current.sharedErrorTitle, tRef.current.errorGeneric);
      clearSharedPayloads();
      return;
    }
    if (resolvedSharedPayloads.length === 0) {
      handledUriRef.current = null;
      return;
    }

    const candidate = firstSharedFile(resolvedSharedPayloads.map(toCandidate));
    const trackingKey = candidate?.uri ?? "__no_file__";
    if (handledUriRef.current === trackingKey || stagingUriRef.current === trackingKey) return;

    const decision = decideSharedFile({
      sessionReady: isReady,
      signedIn: isAuthenticated,
      canManage,
      validation: validateSharedFile(candidate ?? EMPTY_CANDIDATE, {
        fallbackName: `shared-${Date.now()}.pdf`,
      }),
    });

    switch (decision.action) {
      case "wait_for_session":
      case "wait_for_sign_in":
        // Kept: the sign-in screen is shown by the session gate, and this runs again once signed in.
        return;
      case "no_permission":
        // Wait for RootNavigator's `/login -> /` redirect before alerting after sign-in.
        if (isOnLogin) return;
        handledUriRef.current = trackingKey;
        Alert.alert(tRef.current.sharedNoPermissionTitle, tRef.current.sharedNoPermission);
        clearSharedPayloads();
        return;
      case "invalid":
        if (isOnLogin) return;
        handledUriRef.current = trackingKey;
        Alert.alert(
          tRef.current.sharedErrorTitle,
          decision.problem === "too_large" ? tRef.current.errorTooLarge : tRef.current.errorNotPdf,
        );
        clearSharedPayloads();
        return;
      case "import": {
        if (isOnLogin) return;
        handledUriRef.current = trackingKey;
        stagingUriRef.current = trackingKey;
        const rawFile = decision.file;

        void (async () => {
          try {
            const staged = await inspectAndStageSharedPdf(rawFile);
            clearSharedPayloads();
            if (!mountedRef.current) {
              if (staged.ok) deleteStagedSharedPdf(staged.file.uri);
              return;
            }
            if (!staged.ok) {
              const message =
                staged.problem === "too_large"
                  ? tRef.current.errorTooLarge
                  : staged.problem === "not_pdf"
                    ? tRef.current.errorNotPdf
                    : tRef.current.errorGeneric;
              Alert.alert(tRef.current.sharedErrorTitle, message);
              return;
            }
            if (!sessionRef.current.isAuthenticated || !sessionRef.current.canManage) {
              deleteStagedSharedPdf(staged.file.uri);
              return;
            }
            offer(staged.file);
            // Only navigate if not already on `/documents`, so active `?spaceId=&spaceName=` filters stay intact.
            if (pathnameRef.current !== "/documents") {
              router.navigate({ pathname: "/documents" });
            }
          } finally {
            if (stagingUriRef.current === trackingKey) {
              stagingUriRef.current = null;
            }
          }
        })();
        return;
      }
    }
  }, [
    resolvedSharedPayloads,
    isResolving,
    error,
    isReady,
    isAuthenticated,
    canManage,
    isOnLogin,
    offer,
    router,
    clearSharedPayloads,
  ]);

  return null;
}
