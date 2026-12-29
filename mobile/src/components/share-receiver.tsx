import { useI18n } from "@/i18n";
import { PERMISSIONS } from "@/utils/permissions";
import {
  decideSharedFile,
  firstSharedFile,
  validateSharedFile,
  type SharedFileCandidate,
} from "@/utils/shared-pdf";
import { useAppSession } from "@/view-models/app-session-context";
import { useSharedPdf } from "@/view-models/shared-pdf-context";
import { useRouter } from "expo-router";
import { useIncomingShare, type ResolvedSharePayload } from "expo-sharing";
import { useEffect, useRef } from "react";
import { Alert } from "react-native";

function toCandidate(payload: ResolvedSharePayload): SharedFileCandidate | null {
  if (payload.contentType === null || payload.contentType === "text" || !payload.contentUri) return null;
  return {
    uri: payload.contentUri,
    name: payload.originalName,
    mimeType: payload.contentMimeType ?? payload.mimeType ?? null,
    size: payload.contentSize,
  };
}

/**
 * Receives a PDF shared from another app's share menu (#136, Android only, mounted by the native layout).
 * `expo-sharing` copies the file to the app cache; this checks it, waits for the session, and either hands it to the
 * documents screen (which runs the usual import: space picker, upload with progress, errors) or explains why not.
 * A share that arrives while signed out is kept: after sign-in the same effect decides again.
 */
export function ShareReceiver() {
  const { translations } = useI18n();
  const router = useRouter();
  const { isReady, isAuthenticated, hasPermission } = useAppSession();
  const { offer, registerClearer } = useSharedPdf();
  const { resolvedSharedPayloads, clearSharedPayloads, isResolving, error } = useIncomingShare();
  const handledUri = useRef<string | null>(null);
  const t = translations.documents.import;
  const canManage = hasPermission(PERMISSIONS.DOCUMENTS_MANAGE);

  useEffect(() => {
    registerClearer(() => {
      handledUri.current = null;
      clearSharedPayloads();
    });
    return () => registerClearer(null);
  }, [registerClearer, clearSharedPayloads]);

  useEffect(() => {
    if (isResolving) return;
    if (error) {
      // The file could not be read (access revoked, app killed the transfer): nothing to keep.
      Alert.alert(t.sharedErrorTitle, t.errorGeneric);
      clearSharedPayloads();
      return;
    }
    if (resolvedSharedPayloads.length === 0) {
      handledUri.current = null;
      return;
    }

    const candidate = firstSharedFile(resolvedSharedPayloads.map(toCandidate));
    if (!candidate) {
      clearSharedPayloads();
      return;
    }
    if (handledUri.current === candidate.uri) return;

    const decision = decideSharedFile({
      sessionReady: isReady,
      signedIn: isAuthenticated,
      canManage,
      validation: validateSharedFile(candidate, { fallbackName: `shared-${Date.now()}.pdf` }),
    });

    switch (decision.action) {
      case "wait_for_session":
      case "wait_for_sign_in":
        // Kept: the sign-in screen is shown by the session gate, and this runs again once signed in.
        return;
      case "no_permission":
        handledUri.current = candidate.uri;
        Alert.alert(t.sharedNoPermissionTitle, t.sharedNoPermission);
        clearSharedPayloads();
        return;
      case "invalid":
        handledUri.current = candidate.uri;
        Alert.alert(
          t.sharedErrorTitle,
          decision.problem === "too_large" ? t.errorTooLarge : t.errorNotPdf,
        );
        clearSharedPayloads();
        return;
      case "import":
        handledUri.current = candidate.uri;
        offer(decision.file);
        router.navigate({ pathname: "/documents" });
        return;
    }
  }, [
    resolvedSharedPayloads,
    isResolving,
    error,
    isReady,
    isAuthenticated,
    canManage,
    offer,
    router,
    clearSharedPayloads,
    t,
  ]);

  return null;
}
