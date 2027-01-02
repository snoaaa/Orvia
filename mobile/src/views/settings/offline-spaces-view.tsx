import { OfflineReason } from "@/components/offline-reason";
import { useI18n } from "@/i18n";
import { useNetworkAction } from "@/view-models/use-network-action";
import { useOfflineSpacesViewModel, type OfflineSpaceRow } from "@/view-models";
import { formatBytes } from "@/utils/offline-download";
import { ActivityIndicator, Alert, Pressable, ScrollView, Switch, Text, View } from "react-native";

function sizeLabel(row: OfflineSpaceRow, { translations, locale }: ReturnType<typeof useI18n>): string {
  if (row.documentCount === 0) return translations.offline.nothingToKeep;
  const count =
    row.documentCount === 1
      ? translations.offline.document
      : translations.offline.documents.replace("{count}", String(row.documentCount));
  const size = formatBytes(row.sizeBytes, locale);
  return `${count} · ${row.unknownSizeCount > 0 ? translations.offline.atLeast.replace("{size}", size) : size}`;
}

function ProgressBar({ fraction }: { fraction: number }) {
  return (
    <View className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <View className="h-full rounded-full bg-foreground" style={{ width: `${Math.round(fraction * 100)}%` }} />
    </View>
  );
}

function ActionButton({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      className={`rounded-lg border border-border px-3 py-1.5 active:opacity-70 ${disabled ? "opacity-50" : ""}`}
    >
      <Text className="text-[13px] text-foreground">{label}</Text>
    </Pressable>
  );
}

function SpaceRow({
  row,
  vm,
}: {
  row: OfflineSpaceRow;
  vm: ReturnType<typeof useOfflineSpacesViewModel>;
}) {
  const i18n = useI18n();
  const { translations, locale } = i18n;
  const t = translations.offline;
  const active = row.state === "downloading" || row.state === "paused";
  const fraction = row.totalBytes > 0 ? Math.min(1, row.downloadedBytes / row.totalBytes) : 0;
  const error = row.state === "error" ? vm.errorMessage(row.errorKind) : null;
  const switchOn = row.state !== "off";
  const downloadGate = useNetworkAction("download");
  // Offline, a space cannot be turned on or resumed (it needs the network); turning it off only deletes local files.
  const disabled =
    !vm.supported ||
    (row.documentCount === 0 && row.state === "off") ||
    (downloadGate.blocked && row.state === "off");

  const confirmRemove = () => {
    Alert.alert(t.removeTitle, t.removeMessage, [
      { text: t.keep, style: "cancel" },
      { text: t.confirmRemove, style: "destructive", onPress: () => void vm.removeData(row) },
    ]);
  };

  return (
    <View className="border-b border-border/40 px-5 py-3.5">
      <View className="flex-row items-center gap-3">
        <View className="flex-1">
          <Text className="text-[17px] text-foreground" numberOfLines={1}>
            {row.spaceName}
          </Text>
          <Text className="mt-0.5 text-[13px] text-muted-foreground">{sizeLabel(row, i18n)}</Text>
        </View>
        <Switch
          accessibilityLabel={t.switchLabel.replace("{name}", row.spaceName)}
          value={switchOn}
          disabled={disabled}
          onValueChange={(value) => void vm.setOffline(row, value)}
        />
      </View>

      {active ? (
        <View className="mt-1">
          <ProgressBar fraction={fraction} />
          <Text className="mt-1.5 text-[13px] text-muted-foreground">
            {row.totalBytes === 0
              ? t.statePreparing
              : (row.state === "paused" ? t.statePaused : t.stateDownloading)
                  .replace("{done}", formatBytes(row.downloadedBytes, locale))
                  .replace("{total}", formatBytes(row.totalBytes, locale))}
          </Text>
          <View className="mt-2 flex-row gap-2">
            {row.state === "paused" ? (
              <ActionButton label={t.resume} disabled={downloadGate.blocked} onPress={() => void vm.resume(row)} />
            ) : (
              <ActionButton label={t.pause} onPress={() => void vm.pause(row)} />
            )}
            <ActionButton label={t.cancel} onPress={() => void vm.setOffline(row, false)} />
          </View>
        </View>
      ) : null}

      {row.state === "ready" ? (
        <View className="mt-1 flex-row items-center justify-between">
          <Text className="text-[13px] text-muted-foreground">
            {t.stateReady.replace("{size}", formatBytes(row.downloadedBytes || row.totalBytes, locale))}
          </Text>
          <ActionButton label={t.removeData} onPress={confirmRemove} />
        </View>
      ) : null}

      {error ? (
        <View className="mt-1">
          <Text accessibilityRole="alert" className="text-[13px] leading-5 text-destructive">
            {error}
          </Text>
          <View className="mt-2 flex-row gap-2">
            <ActionButton label={t.retry} disabled={downloadGate.blocked} onPress={() => void vm.resume(row)} />
            <ActionButton label={t.removeData} onPress={confirmRemove} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** Settings > Offline spaces (#287): pick the spaces to keep on the phone, with the real size of each. */
export function OfflineSpacesView() {
  const { translations } = useI18n();
  const t = translations.offline;
  const vm = useOfflineSpacesViewModel();
  const downloadGate = useNetworkAction("download");

  return (
    <ScrollView
      className="flex-1 bg-background text-foreground"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="pb-10"
    >
      <Text className="px-5 pt-4 text-[14px] leading-5 text-muted-foreground">{t.intro}</Text>
      {vm.freeSpaceLabel ? (
        <Text className="px-5 pt-2 text-[13px] text-muted-foreground">{vm.freeSpaceLabel}</Text>
      ) : null}
      {!vm.supported ? (
        <Text className="mx-5 mt-3 rounded-xl bg-muted px-4 py-3 text-[14px] text-foreground">{t.webOnlyNote}</Text>
      ) : null}
      <OfflineReason reason={downloadGate.reason} className="mt-2 px-5" />
      {vm.isOffline ? (
        <Text className="mx-5 mt-3 rounded-xl bg-muted px-4 py-3 text-[14px] text-foreground">{t.offlineNotice}</Text>
      ) : null}

      <View className="mt-3">
        {!vm.allowed ? (
          <Text className="px-5 py-8 text-center text-[15px] text-muted-foreground">{t.notAllowed}</Text>
        ) : vm.isLoading && vm.rows.length === 0 ? (
          <ActivityIndicator className="mt-8" />
        ) : vm.loadFailed ? (
          <View className="items-center px-5 py-8">
            <Text className="text-center text-[15px] text-muted-foreground">{t.loadError}</Text>
            <View className="mt-3">
              <ActionButton label={t.retry} onPress={vm.reload} />
            </View>
          </View>
        ) : vm.rows.length === 0 ? (
          <Text className="px-5 py-8 text-center text-[15px] text-muted-foreground">{t.empty}</Text>
        ) : (
          vm.rows.map((row) => <SpaceRow key={row.spaceId} row={row} vm={vm} />)
        )}
      </View>
    </ScrollView>
  );
}

