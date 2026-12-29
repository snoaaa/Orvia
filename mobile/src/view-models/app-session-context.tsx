import type { AuthenticatedUser } from "@/models/auth";
import {
  authService,
  chatService,
  getAccessToken,
  localStorage,
  offlineService,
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
import React, {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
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

  // #287: while online, bring the downloaded spaces up to date (new versions, revoked or removed documents).
  // Only users allowed to keep spaces offline, and only on the phone; offline it quietly does nothing.
  const canKeepOffline = hasPermission(user, PERMISSIONS.OFFLINE_SELECT);
  useEffect(() => {
    if (!userId || !canKeepOffline || !offlineService.isSupported) return;
    void offlineService.syncAll(userId).catch(() => {});
  }, [userId, canKeepOffline]);

  // #291: at the next sync (app start / sign-in / when the network returns / app back in the foreground), apply
  // the removals the server sends for what the user may no longer see. Offline, the request fails quietly and
  // the saved cursor makes the next pass resume where it stopped.
  const { status: networkStatus } = useNetwork();
  useEffect(() => {
    if (!userId || networkStatus === "offline") return;
    void syncFeedService.sync(userId).catch(() => {});
  }, [userId, networkStatus]);

  useEffect(() => {
    if (!userId) return;
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void syncFeedService.sync(userId).catch(() => {});
    });
    return () => subscription.remove();
  }, [userId]);

  const signOut = useCallback(async () => {
    await authService.logout();
    offlineService.stopAll();
    await localStorage.clearOfflineData().catch(() => {});
    setSessionEndNotice(null);
    setUser(null);
  }, []);

  useEffect(() => {
    let active = true;
    // Session ended by the API (expired/revoked): drop the user, wipe cached data → login screen.
    registerUnauthorizedHandler(() => {
      setAccessToken(null);
      setUser(null);
      offlineService.stopAll();
      void localStorage.clearOfflineData().catch(() => {});
    });
    // The account was suspended (#134): same sign-out, wipe persisted keystore tokens, and keep notice.
    registerSuspendedAccountHandler(() => {
      setAccessToken(null);
      setUser(null);
      setSessionEndNotice("suspended");
      void authService.clearLocalSession().catch(() => {});
      offlineService.stopAll();
      void localStorage.clearOfflineData().catch(() => {});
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
  }, [loadSession]);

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
