import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { MessageCitation } from "@/models/chat";
import { citationNotice, parseCitationPageDisplay } from "@/utils/chat-helpers";
import { useNetwork } from "@/view-models/network-context";
import { useCitationOfflineAvailability } from "./offline-badge";
import { cn } from "@/utils/tailwind";
import {
  AlertCircle,
  BookOpen,
  CircleCheck,
  CloudOff,
  ExternalLink,
  FileText,
  Highlighter,
  RefreshCw,
  X,
} from "lucide-react-native";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

function formatLocationLabel(
  pageOrImageId: string,
  format: (template: string, params?: Record<string, string | number>) => string,
  pageTemplate: string,
): string {
  const parsed = parseCitationPageDisplay(pageOrImageId);
  return parsed.kind === "page"
    ? format(pageTemplate, { page: parsed.page })
    : parsed.label;
}

/** Icon and texts of a source that cannot be opened: re-indexing (comes back) or no longer available. */
function useCitationNotice(citation: MessageCitation | null) {
  const { translations } = useI18n();
  const notice = citation ? citationNotice(citation) : null;
  if (!notice) return null;
  return notice === "reindexing"
    ? {
        icon: RefreshCw,
        title: translations.chat.sourceReindexingTitle,
        description: translations.chat.sourceReindexingDesc,
      }
    : {
        icon: AlertCircle,
        title: translations.chat.sourceUnavailableTitle,
        description: translations.chat.sourceUnavailableDesc,
      };
}

export function MessageCitationsBar({
  citations,
  onSelectCitation,
}: {
  citations?: MessageCitation[];
  onSelectCitation: (citation: MessageCitation) => void;
}) {
  const { translations, format } = useI18n();
  const isAvailableOffline = useCitationOfflineAvailability();
  if (!citations || citations.length === 0) return null;

  return (
    <View className="mt-1.5 gap-1.5">
      <Text className="text-[11px] font-medium text-muted-foreground">
        {format(translations.chat.sourcesCount, { count: citations.length })}
      </Text>
      <View className="flex-row flex-wrap gap-1.5">
        {citations.map((citation) => {
          const notice = citationNotice(citation);
          const unavailable = notice !== null;
          const removed = notice === "removed";
          const loc = formatLocationLabel(
            citation.pageOrImageId,
            format,
            translations.viewer.pageShort,
          );
          return (
            <Pressable
              key={citation.id}
              onPress={() => onSelectCitation(citation)}
              accessibilityRole="button"
              accessibilityLabel={
                unavailable
                  ? `[${citation.marker}] ${citation.documentName} (${
                      removed
                        ? translations.chat.sourceUnavailableTitle
                        : translations.chat.sourceReindexingTitle
                    })`
                  : `[${citation.marker}] ${citation.documentName} · ${loc} (${
                      isAvailableOffline(citation)
                        ? translations.network.sourceAvailable
                        : translations.network.sourceNotDownloaded
                    })`
              }
              className={cn(
                "min-h-[32px] flex-row items-center gap-1.5 rounded-full border px-2.5 py-1 active:opacity-75",
                unavailable
                  ? "bg-muted/60 border-border/50"
                  : "bg-card border-border/80 active:bg-muted",
              )}
            >
              <View className="px-1 py-0.5 rounded bg-muted border border-border/60">
                <Text
                  className={cn(
                    "text-[11px] font-semibold",
                    unavailable ? "text-muted-foreground" : "text-foreground",
                  )}
                >
                  [{citation.marker}]
                </Text>
              </View>
              <Text
                numberOfLines={1}
                className={cn(
                  "text-[12px] font-medium max-w-[155px]",
                  unavailable ? "text-muted-foreground" : "text-foreground",
                  removed && "line-through",
                )}
              >
                {citation.documentName}
              </Text>
              <Text className="text-[11px] text-muted-foreground">
                · {loc}
              </Text>
              {unavailable ? (
                <Icon
                  icon={removed ? AlertCircle : RefreshCw}
                  className="w-3 h-3 text-muted-foreground"
                />
              ) : (
                <Icon
                  icon={isAvailableOffline(citation) ? CircleCheck : CloudOff}
                  className="w-3 h-3 text-muted-foreground"
                />
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function CitationReferenceModal({
  visible,
  citations,
  activeCitationId,
  onSelectCitation,
  onClose,
  onOpenDocument,
}: {
  visible: boolean;
  citations: MessageCitation[];
  activeCitationId: string | null;
  onSelectCitation: (citation: MessageCitation) => void;
  onClose: () => void;
  onOpenDocument: (citation: MessageCitation) => void;
}) {
  const { translations, format } = useI18n();
  const insets = useSafeAreaInsets();
  const isWeb = Platform.OS === "web";

  const activeCitation =
    citations.find((c) => c.id === activeCitationId) ?? citations[0] ?? null;
  const notice = useCitationNotice(activeCitation);
  const isAvailableOffline = useCitationOfflineAvailability();
  const { isOffline } = useNetwork();

  if (!activeCitation) {
    return null;
  }

  const locationLabel = formatLocationLabel(
    activeCitation.pageOrImageId,
    format,
    translations.chat.citationLocationPage,
  );
  const versionLabel =
    activeCitation.versionNumber >= 1
      ? format(translations.documents.versionLabel, {
          version: activeCitation.versionNumber,
        })
      : null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType={isWeb ? "fade" : "slide"}
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1"
      >
        <View
          className={cn(
            "flex-1 bg-black/40",
            isWeb ? "items-center justify-center px-4" : "justify-end",
          )}
        >
          <Pressable
            onPress={onClose}
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel={translations.chat.dismiss}
          />
          <View
            style={
              !isWeb
                ? { paddingBottom: Math.max(insets.bottom, 16) }
                : undefined
            }
            className={cn(
              "bg-card border border-border shadow-float border-continuous overflow-hidden",
              isWeb
                ? "w-full max-w-[480px] max-h-[82vh] rounded-2xl"
                : "w-full max-h-[84%] rounded-t-3xl",
            )}
          >
            {/* Sheet grabber on native */}
            {!isWeb && (
              <View className="items-center pt-2.5 pb-1">
                <View className="w-9 h-1 rounded-full bg-border" />
              </View>
            )}

            {/* Header */}
            <View className="flex-row items-center justify-between px-5 py-3.5 border-b border-border/60">
              <View className="flex-row items-center gap-2 flex-1 min-w-0">
                <View className="px-2 py-0.5 rounded-md bg-muted border border-border">
                  <Text className="text-[12px] font-semibold text-foreground">
                    [{activeCitation.marker}]
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  className="text-[17px] font-semibold text-foreground"
                >
                  {translations.chat.citationReferenceTitle}
                </Text>
              </View>
              <Pressable
                onPress={onClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={translations.chat.dismiss}
                className="w-9 h-9 rounded-xl items-center justify-center active:bg-muted"
              >
                <Icon icon={X} className="w-4.5 h-4.5 text-foreground" />
              </Pressable>
            </View>

            {/* Switcher tabs when answer has multiple citations */}
            {citations.length > 1 && (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerClassName="px-5 py-2.5 gap-1.5 border-b border-border/40"
              >
                {citations.map((item) => {
                  const selected = item.id === activeCitation.id;
                  return (
                    <Pressable
                      key={item.id}
                      onPress={() => onSelectCitation(item)}
                      accessibilityRole="button"
                      className={cn(
                        "flex-row items-center gap-1.5 rounded-full border px-3 py-1.5",
                        selected
                          ? "bg-foreground border-foreground"
                          : "bg-muted/70 border-border/70 active:opacity-75",
                      )}
                    >
                      <Text
                        className={cn(
                          "text-[12px] font-semibold",
                          selected ? "text-background" : "text-foreground",
                        )}
                      >
                        [{item.marker}]
                      </Text>
                      <Text
                        numberOfLines={1}
                        className={cn(
                          "text-[12px] max-w-[140px]",
                          selected ? "text-background" : "text-muted-foreground",
                          citationNotice(item) === "removed" && "line-through",
                        )}
                      >
                        {item.documentName}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}

            {/* Scrollable citation metadata + excerpt */}
            <ScrollView
              key={activeCitation.id}
              contentContainerClassName="px-5 py-4 gap-4"
              showsVerticalScrollIndicator={false}
            >
              {/* Document identity + version + page/image ID */}
              <View className="rounded-xl bg-muted/60 border border-border/70 p-3.5 gap-2">
                <View className="flex-row items-start gap-2.5">
                  <View className="w-8 h-8 rounded-lg bg-card border border-border/70 items-center justify-center shrink-0 mt-0.5">
                    <Icon icon={FileText} className="w-4 h-4 text-foreground" />
                  </View>
                  <View className="flex-1 min-w-0 gap-1">
                    <Text
                      selectable
                      className={cn(
                        "text-[15px] font-semibold text-foreground leading-snug",
                        notice && "text-muted-foreground",
                      )}
                    >
                      {activeCitation.documentName}
                    </Text>
                    <View className="flex-row items-center flex-wrap gap-1.5">
                      {versionLabel && (
                        <View className="rounded-md bg-card border border-border/70 px-2 py-0.5">
                          <Text className="text-[12px] font-medium text-muted-foreground">
                            {versionLabel}
                          </Text>
                        </View>
                      )}
                      <View className="rounded-md bg-card border border-border/70 px-2 py-0.5">
                        <Text className="text-[12px] font-medium text-foreground">
                          {locationLabel}
                        </Text>
                      </View>
                      {activeCitation.zone && !notice && (
                        <View className="flex-row items-center gap-1 rounded-md bg-card border border-border/70 px-2 py-0.5">
                          <Icon
                            icon={Highlighter}
                            className="w-3 h-3 text-muted-foreground"
                          />
                          <Text className="text-[11px] font-medium text-muted-foreground">
                            {translations.chat.citationZoneAvailable}
                          </Text>
                        </View>
                      )}
                    </View>
                  </View>
                </View>
              </View>

              {/* Notice when the source is re-indexing, deleted or no longer shared (#127, #141, #279) */}
              {notice && (
                <View
                  accessibilityLiveRegion="polite"
                  className="rounded-xl bg-muted border border-border p-3.5 flex-row items-start gap-2.5"
                >
                  <View className="mt-0.5">
                    <Icon
                      icon={notice.icon}
                      className="w-4 h-4 text-foreground"
                    />
                  </View>
                  <View className="flex-1 gap-1">
                    <Text className="text-[13px] font-semibold text-foreground">
                      {notice.title}
                    </Text>
                    <Text className="text-[12px] text-muted-foreground leading-relaxed">
                      {notice.description}
                    </Text>
                  </View>
                </View>
              )}

              {/* Stored on this device or not (#290) */}
              {!notice && (
                <View className="flex-row items-center gap-2">
                  <Icon
                    icon={isAvailableOffline(activeCitation) ? CircleCheck : CloudOff}
                    className="w-3.5 h-3.5 text-muted-foreground"
                  />
                  <Text className="text-[12px] text-muted-foreground">
                    {isAvailableOffline(activeCitation)
                      ? translations.network.sourceAvailable
                      : translations.network.sourceNotDownloaded}
                  </Text>
                </View>
              )}

              {/* Source excerpt */}
              {Boolean(activeCitation.excerpt?.trim()) && (
                <View className="gap-1.5">
                  <Text className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {translations.chat.citationExcerptLabel}
                  </Text>
                  <View className="rounded-r-xl border-l-2 border-foreground/70 bg-muted/40 pl-3.5 pr-3 py-2.5">
                    <Text
                      selectable
                      className="text-[14px] leading-relaxed text-foreground"
                    >
                      {activeCitation.excerpt.trim()}
                    </Text>
                  </View>
                </View>
              )}
            </ScrollView>

            {/* Footer action */}
            <View
              className={cn(
                "px-5 pt-3 border-t border-border/60",
                isWeb ? "pb-5" : "pb-2",
              )}
            >
              {notice ? (
                <View className="min-h-[44px] flex-row items-center justify-center gap-2 rounded-xl bg-muted border border-border px-4 py-3 opacity-70">
                  <Icon
                    icon={notice.icon}
                    className="w-4 h-4 text-muted-foreground"
                  />
                  <Text className="text-[14px] font-medium text-muted-foreground">
                    {notice.title}
                  </Text>
                </View>
              ) : isOffline && !isAvailableOffline(activeCitation) ? (
                // Offline and not downloaded: the document cannot be opened, and the reason is shown (#290).
                <View
                  accessibilityLiveRegion="polite"
                  className="min-h-[44px] flex-row items-start gap-2.5 rounded-xl bg-muted border border-border px-4 py-3"
                >
                  <Icon icon={CloudOff} className="w-4 h-4 mt-0.5 text-muted-foreground" />
                  <View className="flex-1 gap-1">
                    <Text className="text-[14px] font-medium text-foreground">
                      {translations.network.sourceNotDownloadedTitle}
                    </Text>
                    <Text className="text-[12px] leading-relaxed text-muted-foreground">
                      {translations.network.sourceNotDownloadedDesc}
                    </Text>
                  </View>
                </View>
              ) : (
                <Pressable
                  onPress={() => onOpenDocument(activeCitation)}
                  accessibilityRole="button"
                  accessibilityLabel={`${translations.chat.openInViewer} (${activeCitation.documentName})`}
                  className="min-h-[44px] flex-row items-center justify-center gap-2 rounded-xl bg-foreground px-4 py-3 active:opacity-80"
                >
                  <Icon icon={BookOpen} className="w-4 h-4 text-background" />
                  <Text className="text-[14px] font-semibold text-background">
                    {translations.chat.openInViewer}
                  </Text>
                  <Icon
                    icon={ExternalLink}
                    className="w-3.5 h-3.5 text-background/80"
                  />
                </Pressable>
              )}
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
