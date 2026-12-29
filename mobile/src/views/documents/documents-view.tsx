import { ImportSpacePickerModal } from "@/components/documents/import-space-picker-modal";
import { ImportStatusBar } from "@/components/documents/import-status-bar";
import { ProcessingFailure } from "@/components/documents/processing-failure";
import { Icon } from "@/components/icon";
import { OfflineReason } from "@/components/offline-reason";
import { PermissionGate } from "@/components/permission-gate";
import { useNetworkAction } from "@/view-models/use-network-action";
import { useI18n } from "@/i18n";
import type { DocumentItem, DocumentTypeFilter } from "@/models/document";
import { detectDocumentSourceKind } from "@/utils/document-citation";
import { PERMISSIONS } from "@/utils/permissions";
import { cn } from "@/utils/tailwind";
import {
  type ProcessingRetryState,
  useDocumentImportViewModel,
  useDocumentsViewModel,
  useSharedPdf,
} from "@/view-models";
import { Stack, useRouter } from "expo-router";
import type { LucideIcon } from "lucide-react-native";
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  File,
  FileText,
  FolderOpen,
  Camera,
  Image as ImageIcon,
  ImagePlus,
  KeyRound,
  Lock,
  Search,
  Upload,
  X,
} from "lucide-react-native";
import { useEffect } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  Text,
  TextInput,
  View,
} from "react-native";

const STATUS_TONES: Record<string, { box: string; text: string }> = {
  pending: { box: "bg-muted", text: "text-muted-foreground" },
  ocr: { box: "bg-blue-500/15", text: "text-blue-600 dark:text-blue-400" },
  segmentation: { box: "bg-blue-500/15", text: "text-blue-600 dark:text-blue-400" },
  indexing: { box: "bg-blue-500/15", text: "text-blue-600 dark:text-blue-400" },
  available: { box: "bg-green-500/15", text: "text-green-600 dark:text-green-400" },
  error: { box: "bg-destructive/15", text: "text-destructive" },
};

/** Processing status of a document version (document managers only, §3.1). */
function StatusBadge({ status }: { status: string }) {
  const { translations, format } = useI18n();
  const t = translations.documents;
  const label = (t.status as Record<string, string>)[status] ?? status;
  const tone = STATUS_TONES[status] ?? STATUS_TONES.pending;
  return (
    <View
      accessibilityLabel={format(t.statusLabel, { status: label })}
      className={`self-start rounded-full px-2.5 py-0.5 ${tone.box}`}
    >
      <Text className={`text-[11px] font-medium ${tone.text}`}>{label}</Text>
    </View>
  );
}

function DocumentRow({
  item,
  showStatus,
  offline,
  retryState,
  onRetry,
  onPress,
}: {
  item: DocumentItem;
  showStatus: boolean;
  offline: boolean;
  retryState: ProcessingRetryState | undefined;
  onRetry: () => void;
  onPress: () => void;
}) {
  const { translations, format } = useI18n();
  const ver = item.currentVersion;
  const sourceKind = detectDocumentSourceKind(ver?.mimeType);

  let rowIcon: LucideIcon = File;
  let typeLabel = translations.documents.typeOther;
  if (sourceKind === "pdf") {
    rowIcon = FileText;
    typeLabel = translations.documents.typePdf;
  } else if (sourceKind === "image") {
    rowIcon = ImageIcon;
    typeLabel = translations.documents.typeImage;
  }

  const versionNo = ver?.versionNo ?? ver?.versionNumber;
  const metaParts: string[] = [typeLabel];
  if (item.author?.trim()) {
    metaParts.unshift(item.author.trim());
  }
  if (versionNo !== undefined) {
    metaParts.push(
      format(translations.documents.versionLabel, { version: versionNo }),
    );
  }
  if (sourceKind === "pdf" && ver?.pageCount && ver.pageCount > 0) {
    metaParts.push(
      format(translations.documents.pagesCount, { count: ver.pageCount }),
    );
  }


  return (
    <Pressable
      onPress={onPress}
      className="flex-row items-center px-5 py-3.5 gap-3.5 active:bg-muted/60 border-b border-border/40"
    >
      <View className="w-10 h-10 rounded-xl bg-muted border border-border/60 items-center justify-center shrink-0">
        <Icon icon={rowIcon} className="w-4.5 h-4.5 text-foreground" />
      </View>

      <View className="flex-1 min-w-0 gap-0.5">
        <Text
          numberOfLines={1}
          className="text-[16px] font-medium text-foreground"
        >
          {item.title}
        </Text>
        <View className="flex-row items-center gap-2">
          <Text
            numberOfLines={1}
            className="text-[13px] text-muted-foreground shrink"
          >
            {metaParts.join(" · ")}
          </Text>
        </View>
        {showStatus && ver ? (
          <View className="gap-1 pt-0.5">
            <StatusBadge status={ver.status} />
            {ver.status === "error" ? (
              <ProcessingFailure
                title={item.title}
                reason={ver.statusError || ver.errorReason}
                offline={offline}
                retryState={retryState}
                onRetry={onRetry}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      <Icon icon={ChevronRight} className="w-4 h-4 text-muted-foreground shrink-0" />
    </Pressable>
  );
}

export function DocumentsView({
  spaceId,
  spaceName,
}: {
  spaceId?: string;
  spaceName?: string;
}) {
  const vm = useDocumentsViewModel({ spaceId });
  // After a successful import the list reloads from page 1 so the new document appears.
  const sharedPdf = useSharedPdf();
  const importVm = useDocumentImportViewModel({
    spaceId,
    spaceName,
    onImported: vm.refresh,
    onSharedFinished: sharedPdf.finish,
  });

  // A PDF shared from another app (#136) is imported here, with the same space picker, upload and errors.
  const { pendingFile, take, finish } = sharedPdf;
  const { canImport, isBusy, importShared } = importVm;
  useEffect(() => {
    if (!pendingFile || !canImport || isBusy) return;
    const file = take();
    if (file && !importShared(file)) finish({ status: "cancelled" }, file.uri);
  }, [pendingFile, canImport, isBusy, take, finish, importShared]);
  const { translations, format } = useI18n();
  const router = useRouter();

  const importLabels = translations.documents.import;
  const importGate = useNetworkAction("import");
  const importActions = [
    { id: "pdf", label: importLabels.importPdf, icon: Upload, onPress: importVm.importPdf },
    { id: "camera", label: importLabels.takePhoto, icon: Camera, onPress: importVm.takePhoto },
    {
      id: "gallery",
      label: importLabels.chooseFromGallery,
      icon: ImagePlus,
      onPress: importVm.pickFromGallery,
    },
  ] as const;

  const filters: { id: DocumentTypeFilter; label: string }[] = [
    { id: "all", label: translations.documents.filterAll },
    { id: "pdf", label: translations.documents.filterPdf },
    { id: "image", label: translations.documents.filterImages },
  ];

  const handleGoBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/");
    }
  };

  const openDocument = (item: DocumentItem) => {
    router.push({
      pathname: "/documents/[id]",
      params: {
        id: item.id,
        title: item.title,
      },
    });
  };

  const renderStateBody = () => {
    if (vm.status === "loading") {
      return (
        <View className="flex-1 items-center justify-center py-20">
          <ActivityIndicator size="large" />
        </View>
      );
    }

    if (vm.status !== "ready") {
      let StateIcon: LucideIcon = AlertCircle;
      let title = translations.documents.errorTitle;
      let description = translations.documents.errorDescription;
      let showRetry = true;

      if (vm.status === "unauthorized") {
        StateIcon = KeyRound;
        title = translations.documents.unauthorizedTitle;
        description = translations.documents.unauthorizedDescription;
      } else if (vm.status === "forbidden") {
        StateIcon = Lock;
        title = translations.documents.forbiddenTitle;
        description = translations.documents.forbiddenDescription;
        showRetry = false;
      }

      return (
        <View className="flex-1 items-center justify-center px-8">
          <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-4">
            <Icon icon={StateIcon} className="w-6 h-6 text-foreground" />
          </View>
          <Text className="text-[18px] font-semibold text-foreground text-center">
            {title}
          </Text>
          <Text className="text-[14px] text-muted-foreground text-center mt-1.5 leading-relaxed max-w-[300px]">
            {description}
          </Text>
          {showRetry && (
            <Pressable
              onPress={vm.retry}
              className="mt-6 rounded-xl bg-foreground px-5 py-2.5 active:opacity-80"
            >
              <Text className="text-[14px] font-medium text-background">
                {translations.documents.retry}
              </Text>
            </Pressable>
          )}
        </View>
      );
    }

    return (
      <FlatList
        data={vm.documents}
        keyExtractor={(item) => item.id}
        contentContainerClassName="pb-10 flex-grow"
        refreshControl={
          <RefreshControl refreshing={vm.refreshing} onRefresh={vm.refresh} />
        }
        renderItem={({ item }) => (
          <DocumentRow
            item={item}
            showStatus={vm.canSeeStatus}
            offline={importGate.blocked}
            retryState={vm.retryStates[item.id]}
            onRetry={() => void vm.retryProcessing(item.id)}
            onPress={() => openDocument(item)}
          />
        )}
        ListEmptyComponent={
          <View className="flex-1 items-center justify-center px-8 py-20">
            <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-4">
              <Icon
                icon={vm.search.trim() ? Search : FolderOpen}
                className="w-6 h-6 text-muted-foreground"
              />
            </View>
            <Text className="text-[17px] font-semibold text-foreground text-center">
              {vm.search.trim()
                ? format(translations.documents.emptySearch, {
                    query: vm.search.trim(),
                  })
                : translations.documents.emptyTitle}
            </Text>
            {!vm.search.trim() && (
              <Text className="text-[14px] text-muted-foreground text-center mt-1.5 max-w-[280px]">
                {translations.documents.emptyDescription}
              </Text>
            )}
          </View>
        }
        ListFooterComponent={
          vm.hasMore ? (
            <View className="py-4 items-center">
              <Pressable
                onPress={vm.loadMore}
                disabled={vm.loadingMore}
                className="rounded-xl bg-muted border border-border px-5 py-2.5 active:opacity-75"
              >
                <Text className="text-[14px] font-medium text-foreground">
                  {vm.loadingMore
                    ? translations.documents.loadingMore
                    : translations.documents.loadMore}
                </Text>
              </Pressable>
            </View>
          ) : undefined
        }
      />
    );
  };

  return (
    <View className="flex-1 bg-background">
      {Platform.OS !== "web" ? (
        <Stack.Screen
          options={{
            title: translations.documents.title,
          }}
        />
      ) : (
        <View className="flex-row items-center gap-3 px-4 py-3 border-b border-border/60 bg-background">
          <Pressable
            onPress={handleGoBack}
            className="w-8 h-8 rounded-lg items-center justify-center hover:bg-accent active:opacity-70"
          >
            <Icon icon={ArrowLeft} className="w-4 h-4 text-foreground" />
          </Pressable>
          <Text className="text-[17px] font-semibold text-foreground">
            {translations.documents.title}
          </Text>
        </View>
      )}

      {Boolean(spaceId?.trim()) && (
        <View className="flex-row items-center px-4 pt-3 bg-background">
          <View className="flex-row items-center gap-1.5 rounded-full bg-muted border border-border pl-3 pr-1.5 py-1 max-w-full">
            <Icon icon={FolderOpen} className="w-3.5 h-3.5 text-muted-foreground" />
            <Text numberOfLines={1} className="text-[13px] font-medium text-foreground shrink">
              {format(translations.documents.filteredBySpace, {
                space: spaceName?.trim() || translations.nav.spaces,
              })}
            </Text>
            <Pressable
              onPress={() => router.setParams({ spaceId: undefined, spaceName: undefined })}
              accessibilityRole="button"
              accessibilityLabel={translations.documents.clearSpaceFilter}
              hitSlop={8}
              className="p-1 rounded-full active:opacity-60"
            >
              <Icon icon={X} className="w-3.5 h-3.5 text-muted-foreground" />
            </Pressable>
          </View>
        </View>
      )}

      {/* Import actions (documents:manage only) and the status of the current import */}
      {vm.status !== "unauthorized" && vm.status !== "forbidden" && (
        <PermissionGate permission={PERMISSIONS.DOCUMENTS_MANAGE}>
          <View className="flex-row flex-wrap items-center gap-2 px-4 pt-3 bg-background">
            {importActions.map((action) => (
              <Pressable
                key={action.id}
                onPress={action.onPress}
                disabled={importVm.isBusy || importGate.blocked}
                accessibilityRole="button"
                accessibilityLabel={action.label}
                className={cn(
                  "flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 active:bg-muted",
                  (importVm.isBusy || importGate.blocked) && "opacity-50",
                )}
              >
                <Icon icon={action.icon} className="w-3.5 h-3.5 text-foreground" />
                <Text className="text-[13px] font-medium text-foreground">{action.label}</Text>
              </Pressable>
            ))}
          </View>
          <OfflineReason reason={importGate.reason} className="px-4" />
          <ImportStatusBar
            state={importVm.state}
            canRetry={importVm.canRetry}
            onCancel={importVm.cancel}
            onRetry={() => void importVm.retry()}
            onDismiss={importVm.dismiss}
          />
          <ImportSpacePickerModal
            visible={importVm.isChoosingSpace}
            onSelect={importVm.chooseSpace}
            onClose={importVm.cancelSpaceChoice}
          />
        </PermissionGate>
      )}

      {/* Search & type filters */}
      {vm.status !== "unauthorized" && vm.status !== "forbidden" && (
        <View className="px-4 pt-3 pb-2.5 border-b border-border/50 gap-2.5 bg-background">
          <View className="flex-row items-center gap-2 rounded-xl bg-muted px-3.5 py-2 border border-border/50">
            <Icon icon={Search} className="w-4 h-4 text-muted-foreground" />
            <TextInput
              value={vm.search}
              onChangeText={vm.setSearch}
              maxLength={200}
              placeholder={translations.documents.searchPlaceholder}
              placeholderTextColor="#8E8E93"
              returnKeyType="search"
              className="flex-1 text-[15px] text-foreground py-0.5"
            />
            {vm.search.length > 0 && (
              <Pressable
                onPress={() => vm.setSearch("")}
                hitSlop={8}
                className="p-0.5 rounded-full active:opacity-60"
              >
                <Icon icon={X} className="w-4 h-4 text-muted-foreground" />
              </Pressable>
            )}
          </View>

          <View className="flex-row items-center gap-2">
            {filters.map((filter) => {
              const active = vm.typeFilter === filter.id;
              return (
                <Pressable
                  key={filter.id}
                  onPress={() => vm.setTypeFilter(filter.id)}
                  className={cn(
                    "px-3.5 py-1.5 rounded-full border",
                    active
                      ? "bg-foreground border-foreground"
                      : "bg-card border-border active:bg-muted",
                  )}
                >
                  <Text
                    className={cn(
                      "text-[13px] font-medium",
                      active ? "text-background" : "text-foreground",
                    )}
                  >
                    {filter.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}

      {vm.isAutoRefreshPaused && (
        <View
          accessibilityLiveRegion="polite"
          className="flex-row items-center gap-3 px-4 py-2.5 bg-muted border-b border-border/50"
        >
          <Text className="flex-1 text-[13px] text-muted-foreground">
            {translations.documents.autoUpdatesPaused}
          </Text>
          <Pressable
            onPress={vm.refresh}
            accessibilityRole="button"
            className="rounded-lg border border-border bg-card px-3 py-1.5 active:bg-muted"
          >
            <Text className="text-[13px] font-medium text-foreground">
              {translations.documents.autoUpdatesPausedAction}
            </Text>
          </Pressable>
        </View>
      )}

      {renderStateBody()}
    </View>
  );
}
