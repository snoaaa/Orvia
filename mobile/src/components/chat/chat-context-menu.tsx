import type { ReactNode } from "react";

export interface ChatRowContextMenuProps {
  openLabel: string;
  renameLabel: string;
  deleteLabel: string;
  onOpen: () => void;
  onRename: () => void;
  onDelete: () => void;
  children: ReactNode;
}

export function ChatRowContextMenu({ children }: ChatRowContextMenuProps) {
  return <>{children}</>;
}
