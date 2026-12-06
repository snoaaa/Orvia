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

interface AppSessionContextValue {
  user: AuthenticatedUser | null;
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
    await authService.bootstrapDevSession();
    if (getAccessToken()) {
      return authService.fetchCurrentUser();
    }
    return null;
  }, []);

  const refreshSession = useCallback(async (): Promise<AuthenticatedUser | null> => {
    setIsLoading(true);
    try {
      const me = await loadSession();
      setUser(me);
      return me;
    } catch {
      setUser(null);
      return null;
    } finally {
      setIsLoading(false);
      setIsReady(true);
    }
  }, [loadSession]);

  const signOut = useCallback(async () => {
    await authService.logout();
    await localStorage.clearOfflineData().catch(() => {});
    setUser(null);
  }, []);

  useEffect(() => {
    let active = true;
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

  const value = useMemo<AppSessionContextValue>(
    () => ({
      user,
      isReady,
      isLoading,
      isAuthenticated: Boolean(user && getAccessToken()),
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
      refreshSession,
      signOut,
    }),
    [user, isReady, isLoading, refreshSession, signOut],
  );

  return <AppSessionContext value={value}>{children}</AppSessionContext>;
}

export function useAppSession(): AppSessionContextValue {
  const ctx = use(AppSessionContext);
  if (!ctx) {
    throw new Error("useAppSession must be used within an AppSessionProvider");
  }
  return ctx;
}
