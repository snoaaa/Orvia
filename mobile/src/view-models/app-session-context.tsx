import type { AuthenticatedUser } from "@/models/auth";
import {
  authService,
  chatService,
  getAccessToken,
  getOfflineOwner,
  localStorage,
  offlineService,
  pendingQuestionService,
  registerSuspendedAccountHandler,
  registerUnauthorizedHandler,
  setAccessToken,
  setOfflineOwner,
  syncFeedService,
} from "@/services";
import {
  canImportDocuments,
  canManageDocuments,
  canReadDocuments,
  canReportAnswers,
  canSaveAnswers,
  canSendMessages,
  canUseOfflineSync,
  getUserPermissions,
  getUserRoles,
  hasAnyPermission,
  hasPermission,
  PERMISSIONS,
  type PermissionCode,
} from "@/utils/permissions";
import { EMPTY_SYNC_FEED_RESULT, type SyncFeedRunResult } from "@/utils/sync-feed";
import React, {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState } from "react-native";
import { useNetwork } from "./network-context";

/**
 * - `booting`: the stored session is being restored (show the splash, no route yet).
 * - `unauthenticated`: no valid session — the sign-in screen is the only screen (#132).
 * - `authenticated`: an internal profile was loaded; the drawer + chat are available.
 */
export type SessionStatus = "booting" | "unauthenticated" | "authenticated";

/** Why the session ended on its own, so the sign-in screen can explain it (#134). */
export type SessionEndNotice = "suspended" | null;

interface AppSessionContextValue {
  user: AuthenticatedUser | null;
  status: SessionStatus;
  isReady: boolean;
  isLoading: boolean;
  isAuthenticated: boolean;
  /** Set when the API refused the account as suspended; cleared on the next successful sign-in. */
  sessionEndNotice: SessionEndNotice;
  roles: string[];
  permissionsCount: number;
  canManageDocuments: boolean;
  canImportDocuments: boolean;
  canReadDocuments: boolean;
  canSendMessages: boolean;
  canSaveAnswers: boolean;
  canReportAnswers: boolean;
  canUseOfflineSync: boolean;
  hasPermission: (code: PermissionCode) => boolean;
  hasAnyPermission: (codes: PermissionCode[]) => boolean;
  /** Runs the Google sign-in flow (#132) and switches the app to the authenticated state. */
  signInWithGoogle: () => Promise<AuthenticatedUser>;
  refreshSession: () => Promise<AuthenticatedUser | null>;
  signOut: () => Promise<void>;
}

const AppSessionContext = createContext<AppSessionContextValue | null>(null);

export function AppSessionProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [isReady, setIsReady] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [sessionEndNotice, setSessionEndNotice] = useState<SessionEndNotice>(null);

  const userRef = useRef<AuthenticatedUser | null>(null);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const stopAndWipeOfflineData = useCallback(() => {
    setOfflineOwner(null);
    pendingQuestionService.stop();
    offlineService.stopAll();
    syncFeedService.stop();
    setAccessToken(null);
    setUser(null);
    return localStorage.clearOfflineData().catch(() => {});
  }, []);

  const loadSession = useCallback(async () => {
    await localStorage.init();
    await chatService.purgeLegacyTemplateSeedChats().catch(() => {});
    // Restores the session from the stored refresh token (rotation), or the dev bypass (#132).
    return authService.restoreSession();
  }, []);

  const refreshSession = useCallback(async (): Promise<AuthenticatedUser | null> => {
    setIsLoading(true);
    try {
      await localStorage.init();
      // A 401 is retried once with a refreshed token by api-client; if the refresh fails the
      // unauthorized handler clears the session. Network errors keep the current session.
      const me = await authService.fetchCurrentUser();
      setSessionEndNotice(null);
      setUser(me);
      return me;
    } catch {
      if (!getAccessToken()) setUser(null);
      return null;
    } finally {
      setIsLoading(false);
      setIsReady(true);
    }
  }, []);

  const signInWithGoogle = useCallback(async (): Promise<AuthenticatedUser> => {
    const me = await authService.signInWithGoogle();
    setSessionEndNotice(null);
    setUser(me);
    return me;
  }, []);

  // Offline cache rows belong to the signed-in user (#286). A layout effect runs before the screens' own
  // effects, so their first fetch already knows the owner.
  const userId = user?.id ?? null;
  useLayoutEffect(() => {
    setOfflineOwner(userId);
  }, [userId]);

  const { status: networkStatus } = useNetwork();
  const networkStatusRef = useRef(networkStatus);
  const prevNetworkForSyncRef = useRef(networkStatus);
  const lastSyncUserIdRef = useRef<string | null>(null);
  const initialSyncSucceededForUserRef = useRef<string | null>(null);
  useEffect(() => {
    networkStatusRef.current = networkStatus;
  }, [networkStatus]);

  // #291 + #287: serialize the differential sync feed before `offlineService.syncAll` so removals/resets
  // always settle before downloads reconcile, and refresh permissions silently when `access` changed.
  const runSyncPass = useCallback(async (targetUserId: string) => {
    if (getOfflineOwner() !== targetUserId) return;
    let res: SyncFeedRunResult = EMPTY_SYNC_FEED_RESULT;
    try {
      res = await syncFeedService.sync(targetUserId);
      if (getOfflineOwner() === targetUserId) {
        initialSyncSucceededForUserRef.current = targetUserId;
      }
    } catch {
      // Offline or server trouble: keep the saved cursor and retry on reconnect/foreground.
      return;
    }
    if (getOfflineOwner() !== targetUserId) return;

    let activeUser = userRef.current;
    if (res.accessChanged) {
      try {
        const me = await authService.fetchCurrentUser();
        if (getOfflineOwner() !== targetUserId) return;
        activeUser = me;
        setUser(me);
      } catch {
        if (getOfflineOwner() !== targetUserId) return;
      }
    }

    const canKeepOffline = hasPermission(activeUser, PERMISSIONS.OFFLINE_SELECT);
    if (!canKeepOffline) {
      offlineService.stopAll();
      if (res.accessChanged && offlineService.isSupported) {
        const stored = await localStorage.getOfflineSpaces(targetUserId).catch(() => []);
        for (const space of stored) {
          if (getOfflineOwner() !== targetUserId) return;
          await offlineService.remove(targetUserId, space.spaceId).catch(() => {});
        }
      }
      return;
    }

    if (offlineService.isSupported) {
      await offlineService.syncAll(targetUserId).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!userId) {
      lastSyncUserIdRef.current = null;
      initialSyncSucceededForUserRef.current = null;
      prevNetworkForSyncRef.current = networkStatus;
      return;
    }
    const userChanged = lastSyncUserIdRef.current !== userId;
    const prevNetwork = prevNetworkForSyncRef.current;
    lastSyncUserIdRef.current = userId;
    prevNetworkForSyncRef.current = networkStatus;

    if (userChanged) {
      initialSyncSucceededForUserRef.current = null;
    }
    if (networkStatus === "offline") return;

    // Avoid a redundant second `/mobile-sync/changes` request right after boot when `unknown -> online`
    // flips solely because the startup sync call itself succeeded.
    if (
      !userChanged &&
      prevNetwork === "unknown" &&
      networkStatus === "online" &&
      initialSyncSucceededForUserRef.current === userId
    ) {
      return;
    }
    void runSyncPass(userId);
  }, [userId, networkStatus, runSyncPass]);

  useEffect(() => {
    if (!userId) return;
    let prevAppState = AppState.currentState;
    const subscription = AppState.addEventListener("change", (next) => {
      const returningToActive = next === "active" && prevAppState !== "active";
      prevAppState = next;
      if (returningToActive && networkStatusRef.current !== "offline") {
        void runSyncPass(userId);
      }
    });
    return () => subscription.remove();
  }, [userId, runSyncPass]);

  const signOut = useCallback(async () => {
    const tokenToRevoke = getAccessToken();
    setSessionEndNotice(null);
    const wipePromise = stopAndWipeOfflineData();
    await authService.clearLocalSession().catch(() => {});
    await wipePromise;
    await authService.revokeSession(tokenToRevoke);
  }, [stopAndWipeOfflineData]);

  useEffect(() => {
    let active = true;
    // Session ended by the API (expired/revoked): drop the user, wipe cached data → login screen.
    registerUnauthorizedHandler(() => {
      void stopAndWipeOfflineData();
    });
    // The account was suspended (#134): same sign-out, wipe persisted keystore tokens, and keep notice.
    registerSuspendedAccountHandler(() => {
      setSessionEndNotice("suspended");
      void stopAndWipeOfflineData();
      void authService.clearLocalSession().catch(() => {});
    });
    loadSession()
      .then((me) => {
        if (active) setUser(me);
      })
      .catch(() => {
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) {
          setIsLoading(false);
          setIsReady(true);
        }
      });
    return () => {
      active = false;
      registerUnauthorizedHandler(null);
      registerSuspendedAccountHandler(null);
    };
  }, [loadSession, stopAndWipeOfflineData]);

  const value = useMemo<AppSessionContextValue>(() => {
    const isAuthenticated = Boolean(user && getAccessToken());
    const status: SessionStatus = !isReady
      ? "booting"
      : isAuthenticated
        ? "authenticated"
        : "unauthenticated";
    return {
      user,
      status,
      isReady,
      isLoading,
      isAuthenticated,
      sessionEndNotice,
      roles: getUserRoles(user),
      permissionsCount: getUserPermissions(user).size,
      canManageDocuments: canManageDocuments(user),
      canImportDocuments: canImportDocuments(user),
      canReadDocuments: canReadDocuments(user),
      canSendMessages: canSendMessages(user),
      canSaveAnswers: canSaveAnswers(user),
      canReportAnswers: canReportAnswers(user),
      canUseOfflineSync: canUseOfflineSync(user),
      hasPermission: (code) => hasPermission(user, code),
      hasAnyPermission: (codes) => hasAnyPermission(user, codes),
      signInWithGoogle,
      refreshSession,
      signOut,
    };
  }, [user, isReady, isLoading, sessionEndNotice, signInWithGoogle, refreshSession, signOut]);

  return <AppSessionContext value={value}>{children}</AppSessionContext>;
}

export function useAppSession(): AppSessionContextValue {
  const ctx = use(AppSessionContext);
  if (!ctx) {
    throw new Error("useAppSession must be used within an AppSessionProvider");
  }
  return ctx;
}
