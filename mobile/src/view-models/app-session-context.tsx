import type { AuthenticatedUser } from "@/models/auth";
import {
  authService,
  chatService,
  getAccessToken,
  localStorage,
  registerUnauthorizedHandler,
  setAccessToken,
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
  type PermissionCode,
} from "@/utils/permissions";
import React, { createContext, use, useCallback, useEffect, useMemo, useState } from "react";

/**
 * - `booting`: the stored session is being restored (show the splash, no route yet).
 * - `unauthenticated`: no valid session — the sign-in screen is the only screen (#132).
 * - `authenticated`: an internal profile was loaded; the drawer + chat are available.
 */
export type SessionStatus = "booting" | "unauthenticated" | "authenticated";

interface AppSessionContextValue {
  user: AuthenticatedUser | null;
  status: SessionStatus;
  isReady: boolean;
  isLoading: boolean;
  isAuthenticated: boolean;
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
    setUser(me);
    return me;
  }, []);

  const signOut = useCallback(async () => {
    await authService.logout();
    await localStorage.clearOfflineData().catch(() => {});
    setUser(null);
  }, []);

  useEffect(() => {
    let active = true;
    // After the token refresh failed, the 401 handler below drops the session → login screen.
    registerUnauthorizedHandler(() => {
      setAccessToken(null);
      setUser(null);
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
  }, [user, isReady, isLoading, signInWithGoogle, refreshSession, signOut]);

  return <AppSessionContext value={value}>{children}</AppSessionContext>;
}

export function useAppSession(): AppSessionContextValue {
  const ctx = use(AppSessionContext);
  if (!ctx) {
    throw new Error("useAppSession must be used within an AppSessionProvider");
  }
  return ctx;
}
