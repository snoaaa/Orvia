import { Icon } from "@/components/icon";
import { PermissionGate } from "@/components/permission-gate";
import { useI18n } from "@/i18n";
import type { DocumentItem, DocumentProcessingState } from "@/models/document";
import { useSpaceDocumentsViewModel, type SpaceDocumentsErrorKind } from "@/view-models";
import { useRouter } from "expo-router";
import { AlertCircle, ChevronLeft, FileText, RefreshCw } from "lucide-react-native";
import { useMemo, type ReactElement } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  Text,
  View,
} from "react-native";

const IS_WEB = Platform.OS === "web";

const BADGE_TONES: Record<DocumentProcessingState, { box: string; text: string }> = {
  pending: { box: "bg-muted", text: "text-muted-foreground" },
  ocr: { box: "bg-blue-500/15", text: "text-blue-600" },
  segmentation: { box: "bg-blue-500/15", text: "text-blue-600" },
  indexing: { box: "bg-blue-500/15", text: "text-blue-600" },
  available: { box: "bg-green-500/15", text: "text-green-600" },
  error: { box: "bg-destructive/15", text: "text-destructive" },
};

function StatusBadge({ status }: { status: DocumentProcessingState }) {
  const { translations, format } = useI18n();
  const t = translations.documents;
  const label = t.status[status] ?? status;
  const tone = BADGE_TONES[status] ?? BADGE_TONES.pending;
  return (
    <View
      accessibilityLabel={format(t.statusLabel, { status: label })}
      className={`self-start rounded-full px-2.5 py-1 ${tone.box}`}
    >
      <Text className={`text-[12px] font-medium ${tone.text}`}>{label}</Text>
    </View>
  );
}

function DocumentRow({ item, showStatus }: { item: DocumentItem; showStatus: boolean }) {
  const { translations, locale, format } = useI18n();
  const t = translations.documents;
  const version = item.currentVersion;

  const date = item.createdAt
    ? new Date(item.createdAt).toLocaleDateString(locale === "fr" ? "fr-FR" : "en-GB", {
        dateStyle: "medium",
      })
    : null;
  const meta = [
    date ? format(t.importedOn, { date }) : null,
    item.author || null,
    version?.pageCount ? format(t.pages, { count: version.pageCount }) : null,
  ].filter((part): part is string => part !== null);

  return (
    <View className="px-5 py-4 gap-1.5 border-b border-border/40">
      <Text numberOfLines={2} className="text-[17px] font-medium text-foreground">
        {item.title}
      </Text>
      {meta.length > 0 ? (
        <Text numberOfLines={1} className="text-[13px] text-muted-foreground">
          {meta.join(" · ")}
        </Text>
      ) : null}
      {/* Processing states are for document managers only (§3.1). */}
      <PermissionGate when={showStatus}>
        {version ? (
          <View className="gap-1">
            <StatusBadge status={version.status} />
            {version.status === "error" ? (
              <Text className="text-[13px] text-destructive">
                {version.statusError || t.errorReasonMissing}
              </Text>
            ) : null}
          </View>
        ) : null}
      </PermissionGate>
    </View>
  );
}

function StateMessage({
  icon,
  title,
  hint,
  actionLabel,
  onAction,
}: {
  icon: typeof FileText;
  title: string;
  hint?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <View className="items-center justify-center pt-24 gap-3 px-10">
      <Icon icon={icon} className="w-10 h-10 text-muted-foreground" />
      <Text className="text-[17px] text-foreground text-center">{title}</Text>
      {hint ? <Text className="text-[14px] text-muted-foreground text-center">{hint}</Text> : null}
      {actionLabel && onAction ? (
        <Pressable
          onPress={onAction}
          accessibilityRole="button"
          className="mt-2 rounded-lg bg-foreground px-5 py-2.5 active:opacity-70"
        >
          <Text className="text-[15px] font-medium text-background">{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function SpaceDocumentsView({
  spaceId,
  spaceName,
}: {
  spaceId: string;
  spaceName?: string;
}) {
  const vm = useSpaceDocumentsViewModel(spaceId);
  const router = useRouter();
  const { translations } = useI18n();
  const t = translations.documents;

  const errorMessages = useMemo<Record<SpaceDocumentsErrorKind, string>>(
    () => ({
      network: t.errorNetwork,
      forbidden: t.errorForbidden,
      unauthenticated: t.errorUnauthenticated,
      generic: t.errorGeneric,
    }),
    [t],
  );

  let empty: ReactElement;
  if (vm.isLoading) {
    empty = (
      <View className="pt-24 items-center">
        <ActivityIndicator accessibilityLabel={t.title} />
      </View>
    );
  } else if (vm.error) {
    empty = (
      <StateMessage
        icon={AlertCircle}
        title={errorMessages[vm.error]}
        actionLabel={t.retry}
        onAction={() => void vm.retry()}
      />
    );
  } else {
    empty = <StateMessage icon={FileText} title={t.empty} hint={t.emptyHint} />;
  }

  const autoRefreshNote = vm.isAutoRefreshing
    ? t.autoRefreshing
    : vm.isAutoRefreshPaused
      ? t.autoRefreshPaused
      : null;

  return (
    <>
      {IS_WEB ? (
        <View className="flex-row items-center justify-between gap-3 px-4 pt-4">
          <View className="flex-1 flex-row items-center gap-1">
            <Pressable
              onPress={() => (router.canGoBack() ? router.back() : router.replace("/spaces"))}
              accessibilityRole="button"
              accessibilityLabel={t.backToSpaces}
              className="rounded-lg p-2 hover:bg-accent active:opacity-60"
            >
              <Icon icon={ChevronLeft} className="w-5 h-5 text-foreground" />
            </Pressable>
            <Text numberOfLines={1} className="flex-1 text-[22px] font-bold text-foreground">
              {spaceName || t.title}
            </Text>
          </View>
          <Pressable
            onPress={() => void vm.refresh()}
            disabled={vm.isRefreshing || vm.isLoading}
            accessibilityRole="button"
            accessibilityLabel={t.refresh}
            className="flex-row items-center gap-1.5 rounded-lg px-3 py-2 hover:bg-accent active:opacity-60 disabled:opacity-40"
          >
            {vm.isRefreshing ? (
              <ActivityIndicator size="small" />
            ) : (
              <Icon icon={RefreshCw} className="w-4 h-4 text-foreground" />
            )}
            <Text className="text-[14px] text-foreground">{t.refresh}</Text>
          </Pressable>
        </View>
      ) : null}

      {autoRefreshNote ? (
        <Text
          accessibilityLiveRegion="polite"
          className="px-5 pt-2 text-[12px] text-muted-foreground"
        >
          {autoRefreshNote}
        </Text>
      ) : null}

      <FlatList
        data={vm.documents}
        keyExtractor={(item) => item.id}
        extraData={vm.canSeeStatus}
        renderItem={({ item }) => <DocumentRow item={item} showStatus={vm.canSeeStatus} />}
        ListEmptyComponent={empty}
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustContentInsets
        automaticallyAdjustsScrollIndicatorInsets
        contentContainerClassName="android:pb-safe pb-0"
        refreshControl={
          <RefreshControl refreshing={vm.isRefreshing} onRefresh={() => void vm.refresh()} />
        }
        onEndReached={vm.loadMore}
        onEndReachedThreshold={0.4}
        ListFooterComponent={
          vm.isLoadingMore ? (
            <View className="py-4">
              <ActivityIndicator accessibilityLabel={t.loadingMore} />
            </View>
          ) : undefined
        }
      />
    </>
  );
}
