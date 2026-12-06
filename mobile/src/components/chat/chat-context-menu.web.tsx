import * as ContextMenu from "@radix-ui/react-context-menu";
import { Edit3, MessageSquare, Trash2 } from "lucide-react-native";
import type { ChatRowContextMenuProps } from "./chat-context-menu";

const MENU_CONTENT_CLASS =
  "z-[100] min-w-[180px] rounded-xl bg-card p-1.5 shadow-float border border-border/40 animate-fade-up";

const MENU_ITEM_CLASS =
  "flex cursor-default select-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-foreground outline-none data-[highlighted]:bg-accent";

const MENU_SEPARATOR_CLASS = "my-1 h-px bg-border/40";

const MENU_DESTRUCTIVE_CLASS =
  "flex cursor-default select-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-red-500 outline-none data-[highlighted]:bg-red-500/10";

export function ChatRowContextMenu({
  openLabel,
  renameLabel,
  deleteLabel,
  onOpen,
  onRename,
  onDelete,
  children,
}: ChatRowContextMenuProps) {
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={MENU_CONTENT_CLASS}>
          <ContextMenu.Item className={MENU_ITEM_CLASS} onSelect={onOpen}>
            <MessageSquare size={14} strokeWidth={1.5} />
            {openLabel}
          </ContextMenu.Item>
          <ContextMenu.Item className={MENU_ITEM_CLASS} onSelect={onRename}>
            <Edit3 size={14} strokeWidth={1.5} />
            {renameLabel}
          </ContextMenu.Item>
          <ContextMenu.Separator className={MENU_SEPARATOR_CLASS} />
          <ContextMenu.Item
            className={MENU_DESTRUCTIVE_CLASS}
            onSelect={onDelete}
          >
            <Trash2 size={14} strokeWidth={1.5} />
            {deleteLabel}
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
