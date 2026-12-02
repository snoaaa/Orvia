import { Icon } from "@/components/icon";
import { PermissionGate } from "@/components/permission-gate";
import { useI18n } from "@/i18n";
import type { Space } from "@/models/space";
import {
  useDrawer,
  useDocumentImportViewModel,
  useSpacesViewModel,
  type ImportState,
  type SpacesErrorKind,
} from "@/view-models";
import { Stack, useRouter, type Href } from "expo-router";
import {
  AlertCircle,
  Camera,
  ChevronRight,
  FolderOpen,
  ImageIcon,
  Menu,
  RefreshCw,
  Search,
  Upload,
} from "lucide-react-native";
import { useMemo, type ReactElement } from "react";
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

const IS_WEB = Platform.OS === "web";

type DocumentImport = ReturnType<typeof useDocumentImportViewModel>;

/** Opens the documents of a space (where a new import shows up as pending). */
function useOpenSpace() {
  const router = useRouter();
  // Built as a string so it also compiles before the typed-routes file is regenerated.
  return (space: Space) =>
    router.push(
      `/spaces/${encodeURIComponent(space.id)}?name=${encodeURIComponent(space.name)}` as Href,
    );
}

function ImportStatus({
  imports,
  state,
  space,
}: {
  imports: DocumentImport;
  state: ImportState;
  space: Space;
}) {
  const { translations, format } = useI18n();
  const openSpace = useOpenSpace();
  const t = translations.spaces;

  if (state.status === "idle") return null;

  if (state.status === "picking") {
    return <Text className="text-[13px] text-muted-foreground">{t.importPicking}</Text>;
  }

  if (state.status === "uploading") {
    return (
      <View className="gap-1.5">
        <Text numberOfLines={1} className="text-[13px] text-muted-foreground">
          {format(t.importUploading, { file: state.fileName, percent: state.percent })}
        </Text>
        <View
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 0, max: 100, now: state.percent }}
          className="h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <View className="h-full bg-foreground" style={{ width: `${state.percent}%` }} />
        </View>
        <Pressable
          onPress={imports.cancel}
          accessibilityRole="button"
          className="self-start py-1 active:opacity-60"
        >
          <Text className="text-[13px] font-medium text-foreground">{t.importCancel}</Text>
        </Pressable>
      </View>
    );
  }

  let message: string;
  let tone = "text-muted-foreground";
  if (state.status === "success") {
    message = format(t.importSuccess, { file: state.fileName });
  } else {
    tone = "text-destructive";
    const messages = {
      invalidType: state.expected === "image" ? t.importErrorNotImage : t.importErrorNotPdf,
      cameraDenied: t.importErrorCameraDenied,
      tooLarge: t.importErrorTooLarge,
      network: t.importErrorNetwork,
      unauthenticated: t.importErrorUnauthenticated,
      generic: t.importErrorGeneric,
    } as const;
    message =
      state.kind === "api"
        ? (state.message ?? messages.generic)
        : messages[state.kind];
  }

  return (
    <View className="gap-1">
      <Text className={`text-[13px] ${tone}`}>{message}</Text>
      <View className="flex-row gap-4">
        {state.status === "success" ? (
          <Pressable
            onPress={() => openSpace(space)}
            accessibilityRole="link"
            className="py-1 active:opacity-60"
          >
            <Text className="text-[13px] font-medium text-foreground">{t.viewDocuments}</Text>
          </Pressable>
        ) : null}
        {imports.canRetry ? (
          <Pressable
            onPress={() => void imports.retry()}
            accessibilityRole="button"
            className="py-1 active:opacity-60"
          >
            <Text className="text-[13px] font-medium text-foreground">{translations.spaces.retry}</Text>
          </Pressable>
        ) : null}
        <Pressable
          onPress={imports.dismiss}
          accessibilityRole="button"
          className="py-1 active:opacity-60"
        >
          <Text className="text-[13px] font-medium text-foreground">{t.importDismiss}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function ImportButton({
  icon,
  label,
  accessibilityLabel,
  disabled,
  onPress,
}: {
  icon: typeof Upload;
  label: string;
  accessibilityLabel: string;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      className="flex-row items-center gap-1.5 rounded-lg bg-secondary px-3 py-2 active:opacity-60 disabled:opacity-40"
    >
      <Icon icon={icon} className="w-4 h-4 text-foreground" />
      <Text className="text-[14px] text-foreground">{label}</Text>
    </Pressable>
  );
}

function SpaceRow({ item, imports }: { item: Space; imports: DocumentImport }) {
  const { translations, format } = useI18n();
  const t = translations.spaces;
  const openSpace = useOpenSpace();
  const rowState = imports.state.status !== "idle" && imports.state.spaceId === item.id ? imports.state : null;

  return (
    <View className="px-5 py-4 gap-1 border-b border-border/40">
      {/* The name/description open the documents; the import buttons below are separate. */}
      <Pressable
        onPress={() => openSpace(item)}
        accessibilityRole="button"
        accessibilityLabel={format(t.openSpaceLabel, { name: item.name })}
        className="gap-1 active:opacity-60"
      >
        <View className="flex-row items-center justify-between gap-3">
          <Text numberOfLines={1} className="flex-1 text-[17px] font-medium text-foreground">
            {item.name}
          </Text>
          {item.language ? (
            <Text className="text-[12px] uppercase text-muted-foreground">{item.language}</Text>
          ) : null}
          <Icon icon={ChevronRight} className="w-4 h-4 text-muted-foreground" />
        </View>
        {item.description ? (
          <Text numberOfLines={2} className="text-[14px] text-muted-foreground">
            {item.description}
          </Text>
        ) : null}
      </Pressable>
      <PermissionGate when={imports.canImport}>
        <View className="mt-2 flex-row flex-wrap gap-2">
          <ImportButton
            icon={Upload}
            label={t.importPdf}
            accessibilityLabel={format(t.importPdfLabel, { name: item.name })}
            disabled={imports.isBusy}
            onPress={() => void imports.importPdf(item)}
          />
          <ImportButton
            icon={Camera}
            label={t.takePhoto}
            accessibilityLabel={format(t.takePhotoLabel, { name: item.name })}
            disabled={imports.isBusy}
            onPress={() => void imports.takePhoto(item)}
          />
          <ImportButton
            icon={ImageIcon}
            label={t.chooseFromGallery}
            accessibilityLabel={format(t.chooseFromGalleryLabel, { name: item.name })}
            disabled={imports.isBusy}
            onPress={() => void imports.pickFromGallery(item)}
          />
        </View>
      </PermissionGate>
      {rowState ? (
        <View className="mt-1">
          <ImportStatus imports={imports} state={rowState} space={item} />
        </View>
      ) : null}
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
  icon: typeof Search;
  title: string;
  hint?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <View className="items-center justify-center pt-24 gap-3 px-10">
      <Icon icon={icon} className="w-10 h-10 text-muted-foreground" />
      <Text className="text-[17px] text-foreground text-center">{title}</Text>
      {hint ? (
        <Text className="text-[14px] text-muted-foreground text-center">{hint}</Text>
      ) : null}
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

export function SpacesView() {
  const vm = useSpacesViewModel();
  const imports = useDocumentImportViewModel();
  const { translations, format } = useI18n();
  const t = translations.spaces;

  const errorMessages = useMemo<Record<SpacesErrorKind, string>>(
    () => ({
      network: t.errorNetwork,
      forbidden: t.errorForbidden,
      unauthenticated: t.errorUnauthenticated,
      generic: t.errorGeneric,
    }),
    [t],
  );

  const searchBox = (
    <View className="px-4 pt-3 pb-2">
      <View className="flex-row items-center gap-2 rounded-xl bg-card px-3">
        <Icon icon={Search} className="w-4 h-4 text-muted-foreground" />
        <TextInput
          value={vm.searchInput}
          onChangeText={vm.setSearchInput}
          placeholder={t.searchPlaceholder}
          accessibilityLabel={t.searchPlaceholder}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="while-editing"
          className="flex-1 py-2.5 text-[16px] text-foreground"
        />
      </View>
    </View>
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
  } else if (vm.isSearching) {
    empty = (
      <StateMessage
        icon={Search}
        title={format(t.emptySearch, { query: vm.searchInput.trim() })}
      />
    );
  } else {
    empty = <StateMessage icon={FolderOpen} title={t.empty} hint={t.emptyHint} />;
  }

  return (
    <>
      {IS_WEB ? (
        <View className="flex-row items-center justify-between px-4 pt-4">
          <Text className="text-[22px] font-bold text-foreground">{t.title}</Text>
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

      <FlatList
        data={vm.spaces}
        keyExtractor={(item) => item.id}
        extraData={imports.state}
        renderItem={({ item }) => <SpaceRow item={item} imports={imports} />}
        ListHeaderComponent={searchBox}
        ListEmptyComponent={empty}
        keyboardShouldPersistTaps="handled"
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

      {!IS_WEB ? <LeftToolbar /> : null}
    </>
  );
}

function LeftToolbar() {
  const { openDrawer } = useDrawer();
  const { translations } = useI18n();

  if (process.env.EXPO_OS === "android") {
    return (
      <Stack.Toolbar placement="left" asChild>
        <Pressable
          onPress={openDrawer}
          accessibilityLabel={translations.nav.openDrawerLabel}
          accessibilityRole="button"
          className="p-2 -ml-1 active:opacity-60"
        >
          <Icon icon={Menu} className="w-6 h-6 text-foreground" />
        </Pressable>
      </Stack.Toolbar>
    );
  }
  return (
    <Stack.Toolbar placement="left">
      <Stack.Toolbar.Button icon="list.bullet" onPress={openDrawer} />
    </Stack.Toolbar>
  );
}
