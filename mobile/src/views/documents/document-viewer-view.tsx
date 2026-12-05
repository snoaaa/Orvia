import {
  CitationExcerptSheet,
  PdfCanvas,
  ViewerBottomBar,
  ViewerStatePanel,
  ZoomableImageViewer,
} from "@/components/document-viewer";
import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { DocumentViewerParams } from "@/models/document";
import { cn } from "@/utils/tailwind";
import { useDocumentViewerViewModel } from "@/view-models";
import { Stack, useRouter } from "expo-router";
import { ArrowLeft, Quote } from "lucide-react-native";
import { useEffect } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

function ViewerHeaderTitle({
  title,
  subtitle,
  centered,
}: {
  title: string;
  subtitle?: string;
  centered?: boolean;
}) {
  return (
    <View
      className={cn(
        "flex-col max-w-[230px]",
        centered ? "items-center" : "items-start",
      )}
    >
      <Text
        numberOfLines={1}
        className="text-[16px] font-semibold text-foreground"
      >
        {title}
      </Text>
      {subtitle && (
        <Text numberOfLines={1} className="text-[12px] text-muted-foreground">
          {subtitle}
        </Text>
      )}
    </View>
  );
}

export function DocumentViewerView(props: DocumentViewerParams) {
  const vm = useDocumentViewerViewModel(props);
  const { translations, format } = useI18n();
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const {
    status,
    sourceKind,
    prevPage,
    nextPage,
    zoomIn,
    zoomOut,
    resetZoom,
  } = vm;

  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    if (status !== "ready") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (sourceKind === "pdf" && event.key === "ArrowLeft") {
        event.preventDefault();
        prevPage();
      } else if (sourceKind === "pdf" && event.key === "ArrowRight") {
        event.preventDefault();
        nextPage();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomIn();
      } else if (event.key === "-") {
        event.preventDefault();
        zoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        resetZoom();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [status, sourceKind, prevPage, nextPage, zoomIn, zoomOut, resetZoom]);

  const handleGoBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/");
    }
  };

  const versionPart =
    vm.versionNumber !== undefined
      ? format(translations.viewer.versionBadge, { version: vm.versionNumber })
      : null;
  const pagePart =
    vm.status === "ready" && vm.sourceKind === "pdf"
      ? format(translations.viewer.pageOf, {
          current: vm.currentPage,
          total: vm.totalPages,
        })
      : null;
  const subtitle = [versionPart, pagePart].filter(Boolean).join(" · ") || undefined;

  const hasCitationOverlay = Boolean(vm.excerpt || vm.zone);

  return (
    <View className="flex-1 bg-background">
      {Platform.OS !== "web" ? (
        <Stack.Screen
          options={{
            title: vm.title,
            headerTitle: () => (
              <ViewerHeaderTitle
                title={vm.title}
                subtitle={subtitle}
                centered={Platform.OS === "ios"}
              />
            ),
            headerRight:
              vm.status === "ready" && hasCitationOverlay
                ? () => (
                    <Pressable
                      onPress={vm.toggleExcerpt}
                      accessibilityLabel={translations.viewer.citedSource}
                      accessibilityRole="button"
                      className={cn(
                        "p-2 rounded-lg active:opacity-60",
                        vm.excerptExpanded && "bg-muted",
                      )}
                    >
                      <Icon icon={Quote} className="w-5 h-5 text-foreground" />
                    </Pressable>
                  )
                : undefined,
          }}
        />
      ) : (
        <View className="flex-row items-center justify-between px-4 py-3 border-b border-border/60 bg-background">
          <View className="flex-row items-center gap-3 flex-1 min-w-0">
            <Pressable
              onPress={handleGoBack}
              className="w-8 h-8 rounded-lg items-center justify-center hover:bg-accent active:opacity-70"
            >
              <Icon icon={ArrowLeft} className="w-4 h-4 text-foreground" />
            </Pressable>
            <ViewerHeaderTitle title={vm.title} subtitle={subtitle} />
          </View>
          {vm.status === "ready" && hasCitationOverlay && (
            <Pressable
              onPress={vm.toggleExcerpt}
              className={cn(
                "flex-row items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 hover:bg-accent",
                vm.excerptExpanded && "bg-muted",
              )}
            >
              <Icon icon={Quote} className="w-3.5 h-3.5 text-foreground" />
              <Text className="text-[12px] font-medium text-foreground">
                {translations.viewer.citedSource}
              </Text>
            </Pressable>
          )}
        </View>
      )}

      {vm.status !== "ready" || !vm.payload ? (
        <ViewerStatePanel
          status={vm.status === "ready" ? "loading" : vm.status}
          onRetry={vm.retry}
          onGoBack={handleGoBack}
        />
      ) : (
        <View className="flex-1 relative">
          {vm.payload.sourceKind === "pdf" ? (
            <PdfCanvas
              pdfBase64={vm.payload.pdfBase64}
              pdfBytes={vm.payload.pdfBytes}
              page={vm.currentPage}
              zoomScale={vm.zoomScale}
              zone={vm.activeZone}
              marker={vm.marker}
              focusSequence={vm.focusSequence}
              onPagesLoaded={vm.onPagesLoaded}
              onRenderError={vm.onRenderError}
            />
          ) : (
            <ZoomableImageViewer
              key={vm.payload.imageUri ?? vm.payload.id}
              uri={vm.payload.imageUri ?? ""}
              headers={vm.payload.imageHeaders}
              zone={vm.activeZone}
              marker={vm.marker}
              zoomScale={vm.zoomScale}
              focusSequence={vm.focusSequence}
              onZoomChange={vm.setZoomScale}
              onRenderError={vm.onRenderError}
            />
          )}

          <View
            pointerEvents="box-none"
            style={{ paddingBottom: Math.max(insets.bottom, 8) }}
            className="absolute left-0 right-0 bottom-0"
          >
            <CitationExcerptSheet
              excerpt={vm.excerpt}
              marker={vm.marker}
              citedPage={vm.citedPage}
              hasZone={Boolean(vm.zone)}
              expanded={vm.excerptExpanded}
              onToggle={vm.toggleExcerpt}
              onFocusZone={vm.jumpToCitation}
            />
            <ViewerBottomBar
              sourceKind={vm.payload.sourceKind}
              currentPage={vm.currentPage}
              totalPages={vm.totalPages}
              citedPage={vm.citedPage}
              zoomScale={vm.zoomScale}
              canZoomIn={vm.canZoomIn}
              canZoomOut={vm.canZoomOut}
              onPrevPage={vm.prevPage}
              onNextPage={vm.nextPage}
              onGoToPage={vm.goToPage}
              onJumpToCitation={vm.jumpToCitation}
              onZoomIn={vm.zoomIn}
              onZoomOut={vm.zoomOut}
              onResetZoom={vm.resetZoom}
            />
          </View>
        </View>
      )}
    </View>
  );
}
