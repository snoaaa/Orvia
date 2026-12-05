import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { DocumentViewerSourceKind } from "@/models/document";
import { cn } from "@/utils/tailwind";
import {
  ChevronLeft,
  ChevronRight,
  LocateFixed,
  Minus,
  Plus,
} from "lucide-react-native";
import { useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
} from "react-native";

interface ViewerBottomBarProps {
  sourceKind: DocumentViewerSourceKind;
  currentPage: number;
  totalPages: number;
  citedPage: number | null;
  zoomScale: number;
  canZoomIn: boolean;
  canZoomOut: boolean;
  onPrevPage: () => void;
  onNextPage: () => void;
  onGoToPage: (page: number) => void;
  onJumpToCitation: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
}

export function ViewerBottomBar({
  sourceKind,
  currentPage,
  totalPages,
  citedPage,
  zoomScale,
  canZoomIn,
  canZoomOut,
  onPrevPage,
  onNextPage,
  onGoToPage,
  onJumpToCitation,
  onZoomIn,
  onZoomOut,
  onResetZoom,
}: ViewerBottomBarProps) {
  const { translations, format } = useI18n();
  const [jumpModalOpen, setJumpModalOpen] = useState(false);
  const [pageInput, setPageInput] = useState("");

  const showJumpToCitation =
    sourceKind === "pdf" && citedPage !== null && currentPage !== citedPage;

  const openJumpModal = () => {
    setPageInput(String(currentPage));
    setJumpModalOpen(true);
  };

  const submitJump = () => {
    const parsed = parseInt(pageInput.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      onGoToPage(parsed);
    }
    setJumpModalOpen(false);
  };

  return (
    <View className="items-center px-3 pb-2">
      {showJumpToCitation && citedPage !== null && (
        <Pressable
          onPress={onJumpToCitation}
          className="mb-2 flex-row items-center gap-1.5 rounded-full bg-foreground px-3.5 py-1.5 shadow-float active:opacity-80"
        >
          <Icon icon={LocateFixed} className="w-3.5 h-3.5 text-background" />
          <Text className="text-[12px] font-medium text-background">
            {format(translations.viewer.jumpToCitation, { page: citedPage })}
          </Text>
        </Pressable>
      )}

      <View className="flex-row items-center rounded-2xl bg-card border border-border px-2 py-1.5 shadow-float border-continuous">
        {sourceKind === "pdf" && (
          <>
            <Pressable
              onPress={onPrevPage}
              disabled={currentPage <= 1}
              accessibilityRole="button"
              className={cn(
                "w-9 h-9 rounded-xl items-center justify-center active:bg-muted",
                currentPage <= 1 && "opacity-35",
              )}
            >
              <Icon icon={ChevronLeft} className="w-4 h-4 text-foreground" />
            </Pressable>

            <Pressable
              onPress={openJumpModal}
              accessibilityRole="button"
              className="px-2.5 py-1.5 rounded-xl active:bg-muted"
            >
              <Text className="text-[13px] font-medium text-foreground">
                {format(translations.viewer.pageOf, {
                  current: currentPage,
                  total: totalPages,
                })}
              </Text>
            </Pressable>

            <Pressable
              onPress={onNextPage}
              disabled={currentPage >= totalPages}
              accessibilityRole="button"
              className={cn(
                "w-9 h-9 rounded-xl items-center justify-center active:bg-muted",
                currentPage >= totalPages && "opacity-35",
              )}
            >
              <Icon icon={ChevronRight} className="w-4 h-4 text-foreground" />
            </Pressable>

            <View className="w-px h-5 bg-border mx-1.5" />
          </>
        )}

        <Pressable
          onPress={onZoomOut}
          disabled={!canZoomOut}
          accessibilityRole="button"
          className={cn(
            "w-9 h-9 rounded-xl items-center justify-center active:bg-muted",
            !canZoomOut && "opacity-35",
          )}
        >
          <Icon icon={Minus} className="w-4 h-4 text-foreground" />
        </Pressable>

        <Pressable
          onPress={onResetZoom}
          accessibilityRole="button"
          className="px-2 py-1.5 rounded-xl active:bg-muted"
        >
          <Text className="text-[13px] font-medium text-muted-foreground min-w-[42px] text-center">
            {Math.round(zoomScale * 100)}%
          </Text>
        </Pressable>

        <Pressable
          onPress={onZoomIn}
          disabled={!canZoomIn}
          accessibilityRole="button"
          className={cn(
            "w-9 h-9 rounded-xl items-center justify-center active:bg-muted",
            !canZoomIn && "opacity-35",
          )}
        >
          <Icon icon={Plus} className="w-4 h-4 text-foreground" />
        </Pressable>
      </View>

      <Modal
        visible={jumpModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setJumpModalOpen(false)}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          className="flex-1"
        >
          <Pressable
            onPress={() => setJumpModalOpen(false)}
            className="flex-1 bg-black/40 items-center justify-center px-6"
          >
            <Pressable
              onPress={() => {}}
              className="w-full max-w-[320px] rounded-2xl bg-card border border-border p-5 shadow-float border-continuous"
            >
              <Text className="text-[17px] font-semibold text-foreground">
                {translations.viewer.goToPageTitle}
              </Text>
              <Text className="text-[13px] text-muted-foreground mt-1 mb-3">
                {format(translations.viewer.goToPageHint, { total: totalPages })}
              </Text>
              <TextInput
                value={pageInput}
                onChangeText={(v) => setPageInput(v.replace(/[^0-9]/g, ""))}
                keyboardType="number-pad"
                placeholder={`1–${totalPages}`}
                placeholderTextColor="#999"
                autoFocus
                selectTextOnFocus
                onSubmitEditing={submitJump}
                className="bg-muted rounded-xl px-4 py-3 text-[16px] text-foreground border border-border"
              />
              <View className="flex-row justify-end gap-2 mt-4">
                <Pressable
                  onPress={() => setJumpModalOpen(false)}
                  className="px-4 py-2 rounded-xl active:bg-muted"
                >
                  <Text className="text-[14px] font-medium text-muted-foreground">
                    {translations.viewer.cancel}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={submitJump}
                  className="px-4 py-2 rounded-xl bg-foreground active:opacity-80"
                >
                  <Text className="text-[14px] font-medium text-background">
                    {translations.viewer.goToPageAction}
                  </Text>
                </Pressable>
              </View>
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}
