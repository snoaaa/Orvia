import React, { createContext, use, useCallback, useMemo, useState } from "react";

interface DrawerContextValue {
  isOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  newChatNonce: number;
  triggerNewChat: () => void;
}

const DrawerContext = createContext<DrawerContextValue | null>(null);

export function DrawerProvider({ children }: { children: React.ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [newChatNonce, setNewChatNonce] = useState(0);

  const openDrawer = useCallback(() => setIsOpen(true), []);
  const closeDrawer = useCallback(() => setIsOpen(false), []);
  const triggerNewChat = useCallback(() => setNewChatNonce((n) => n + 1), []);

  const value = useMemo(
    () => ({ isOpen, openDrawer, closeDrawer, newChatNonce, triggerNewChat }),
    [isOpen, openDrawer, closeDrawer, newChatNonce, triggerNewChat],
  );

  return <DrawerContext value={value}>{children}</DrawerContext>;
}

export function useDrawer(): DrawerContextValue {
  const context = use(DrawerContext);
  if (!context) {
    throw new Error("useDrawer must be used within a DrawerProvider");
  }
  return context;
}
