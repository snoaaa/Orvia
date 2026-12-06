import React, { createContext, use, useCallback, useMemo, useState } from "react";

export interface OpenConversationRequest {
  id: string;
  nonce: number;
}

interface DrawerContextValue {
  isOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  newChatNonce: number;
  triggerNewChat: () => void;
  activeConversationId: string | null;
  setActiveConversationId: (id: string | null) => void;
  openConversationRequest: OpenConversationRequest | null;
  selectConversation: (conversationId: string) => void;
  conversationsRevision: number;
  notifyConversationsChanged: () => void;
}

const DrawerContext = createContext<DrawerContextValue | null>(null);

export function DrawerProvider({ children }: { children: React.ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [newChatNonce, setNewChatNonce] = useState(0);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [openConversationRequest, setOpenConversationRequest] =
    useState<OpenConversationRequest | null>(null);
  const [conversationsRevision, setConversationsRevision] = useState(0);

  const openDrawer = useCallback(() => setIsOpen(true), []);
  const closeDrawer = useCallback(() => setIsOpen(false), []);
  const triggerNewChat = useCallback(() => {
    setActiveConversationId(null);
    setOpenConversationRequest(null);
    setNewChatNonce((n) => n + 1);
  }, []);

  const selectConversation = useCallback((conversationId: string) => {
    const cleanId = conversationId.trim();
    if (!cleanId) return;
    setActiveConversationId(cleanId);
    setOpenConversationRequest((prev) => ({
      id: cleanId,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, []);

  const notifyConversationsChanged = useCallback(() => {
    setConversationsRevision((r) => r + 1);
  }, []);

  const value = useMemo(
    () => ({
      isOpen,
      openDrawer,
      closeDrawer,
      newChatNonce,
      triggerNewChat,
      activeConversationId,
      setActiveConversationId,
      openConversationRequest,
      selectConversation,
      conversationsRevision,
      notifyConversationsChanged,
    }),
    [
      isOpen,
      openDrawer,
      closeDrawer,
      newChatNonce,
      triggerNewChat,
      activeConversationId,
      openConversationRequest,
      selectConversation,
      conversationsRevision,
      notifyConversationsChanged,
    ],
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
