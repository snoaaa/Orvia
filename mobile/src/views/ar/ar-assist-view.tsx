import { Icon } from "@/components/icon";
import { SafeAreaView } from "@/components/tw";
import { useI18n } from "@/i18n";
import type { ArEvidencePassage } from "@/services/ar-service";
import { getAccessToken, getCurrentBaseUrl } from "@/services/api";
import { toPercent } from "@/utils/ar-helpers";
import { formatDateTime } from "@/utils/date-time";
import { canUseAr } from "@/utils/permissions";
import { useAppSession, useArViewModel, useDrawer } from "@/view-models";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Stack, useRouter } from "expo-router";
import type { CameraView as CameraViewType } from "expo-camera";
import { Lock, Menu } from "lucide-react-native";
import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";

function fullMediaUrl(path: string | null): string | null {
  if (!path) return null;
  if (path.startsWith("http")) return path;
  return `${getCurrentBaseUrl()}${path}`;
}

function LeftDrawerToolbar() {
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

/** Fetches protected intervention photos via Bearer header on web where `<Image headers>` is ignored. */
function AuthenticatedPhoto({ uri, token }: { uri: string; token: string | null }) {
  const [webBlobUrl, setWebBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    let active = true;
    let createdUrl: string | null = null;
    void (async () => {
      try {
        const res = await fetch(uri, {
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        if (!res.ok) return;
        const blob = await res.blob();
        if (!active || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
        createdUrl = URL.createObjectURL(blob);
        setWebBlobUrl(createdUrl);
      } catch {
        // Best effort: image stays hidden if unreadable.
      }
    })();
    return () => {
      active = false;
      if (createdUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [token, uri]);

  const resolvedUri = Platform.OS === "web" ? webBlobUrl : uri;
  if (!resolvedUri) return null;

  return (
    <Image
      source={
        Platform.OS === "web"
          ? { uri: resolvedUri }
          : { uri: resolvedUri, headers: token ? { Authorization: `Bearer ${token}` } : undefined }
      }
      style={{ width: "100%", height: 280 }}
      resizeMode="contain"
    />
  );
}

/**
 * AR assistance screen (spec §8.1): select a space/fiche or scan a QR marker / recognise the equipment from a
 * camera frame, live camera overlay with step markers, instruction, warning, RAG proof ("Voir la preuve"),
 * step confirmation, annotated photo and the intervention history.
 */
export function ArAssistView() {
  const router = useRouter();
  const { user } = useAppSession();
  const allowed = canUseAr(user);
  const vm = useArViewModel();
  const { translations, format, locale } = useI18n();
  const t = translations.ar;
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraViewType | null>(null);

  const cameraMode = allowed && (vm.mode === "scan" || vm.mode === "recognize" || vm.mode === "assist");

  useEffect(() => {
    if (!cameraMode) return;
    if (permission && !permission.granted && permission.canAskAgain) {
      void requestPermission();
    }
  }, [cameraMode, permission, requestPermission]);

  const token = getAccessToken();

  const openProof = (passage: ArEvidencePassage) => {
    router.push({
      pathname: "/documents/[id]",
      params: {
        id: passage.documentId,
        version: passage.versionId,
        versionNo: passage.versionNumber != null ? String(passage.versionNumber) : undefined,
        page: String(passage.pageNumber),
        pageOrImageId: passage.pageOrImageId,
        title: passage.documentTitle,
        excerpt: passage.excerpt,
        ...(passage.zone ? { zone: JSON.stringify(passage.zone) } : {}),
      },
    } as never);
  };

  const capturePhoto = async (): Promise<void> => {
    if (!permission?.granted) {
      const next = await requestPermission();
      if (!next.granted) {
        vm.reportError(t.cameraPermissionNeeded);
        return;
      }
    }
    const camera = cameraRef.current;
    if (!camera) {
      vm.reportError(t.cameraPermissionNeeded);
      return;
    }
    try {
      const picture = await camera.takePictureAsync({ quality: 0.6 });
      if (!picture?.uri) return;
      await vm.takeAnnotatedPhoto({ uri: picture.uri });
    } catch {
      vm.reportError(t.cameraError);
    }
  };

  const captureRecognition = async (): Promise<void> => {
    const camera = cameraRef.current;
    if (!camera || vm.recognizing) return;
    try {
      const picture = await camera.takePictureAsync({ quality: 0.5 });
      if (!picture?.uri) return;
      await vm.handleRecognizedPhoto({ uri: picture.uri });
    } catch {
      vm.reportError(t.cameraError);
    }
  };

  const statusLabel = (status: string): string => {
    if (status === "completed") return t.statusCompleted;
    if (status === "aborted") return t.statusAborted;
    return t.statusInProgress;
  };

  const cameraPermissionBlock = (
    <View className="flex-1 items-center justify-center bg-black px-6">
      <Text className="mb-3 text-center text-base text-white">
        {permission?.granted ? "" : t.cameraPermissionNeeded}
      </Text>
      {!permission?.granted ? (
        <Pressable
          className="rounded-xl bg-white px-4 py-2"
          onPress={() => void requestPermission()}
        >
          <Text className="text-base font-semibold text-black">{t.cameraPermissionGrant}</Text>
        </Pressable>
      ) : null}
    </View>
  );

  if (!allowed) {
    return (
      <SafeAreaView className="flex-1 bg-background" edges={["bottom", "left", "right"]}>
        <Stack.Screen options={{ headerShown: true }} />
        <LeftDrawerToolbar />
        <View className="flex-1 items-center justify-center px-8">
          <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-4">
            <Icon icon={Lock} className="w-6 h-6 text-foreground" />
          </View>
          <Text className="text-[18px] font-semibold text-foreground text-center">
            {t.forbiddenTitle}
          </Text>
          <Text className="text-[14px] text-muted-foreground text-center mt-1.5 leading-relaxed max-w-[300px]">
            {t.forbiddenDescription}
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView
      className={cameraMode ? "flex-1 bg-black" : "flex-1 bg-background"}
      edges={cameraMode ? ["top", "bottom", "left", "right"] : ["bottom", "left", "right"]}
    >
      <Stack.Screen options={{ headerShown: !cameraMode }} />
      {!cameraMode ? <LeftDrawerToolbar /> : null}
      {vm.error ? (
        <View className="mx-4 mt-2 rounded-xl bg-red-100 px-4 py-2">
          <Text className="text-sm text-red-700" onPress={vm.clearError}>
            {vm.error}
          </Text>
        </View>
      ) : null}
      {vm.notice ? (
        <View className="mx-4 mt-2 rounded-xl bg-emerald-100 px-4 py-2">
          <Text className="text-sm text-emerald-700">{vm.notice}</Text>
        </View>
      ) : null}

      {vm.mode === "setup" ? (
        <ScrollView className="flex-1" contentContainerStyle={{ padding: 16, paddingBottom: 32 }}>
          <Text className="text-2xl font-bold text-foreground">{t.title}</Text>
          <Text className="mt-1 text-sm text-muted-foreground">{t.subtitle}</Text>

          <View className="mt-4 flex-row flex-wrap gap-2">
            <Pressable
              className="rounded-xl bg-primary px-4 py-2 active:opacity-80"
              onPress={vm.startScan}
            >
              <Text className="text-sm font-semibold text-[color:var(--primary-foreground)]">
                {t.scanQr}
              </Text>
            </Pressable>
            <Pressable
              className="rounded-xl border border-border px-4 py-2 active:bg-muted"
              onPress={vm.startRecognize}
            >
              <Text className="text-sm font-semibold text-foreground">{t.recognize}</Text>
            </Pressable>
            <Pressable
              className="rounded-xl border border-border px-4 py-2 active:bg-muted"
              onPress={vm.openHistory}
            >
              <Text className="text-sm font-semibold text-foreground">{t.history}</Text>
            </Pressable>
          </View>

          <Text className="mt-5 text-sm font-semibold text-foreground">{t.chooseSpace}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} className="mt-2">
            <Pressable
              className={`mr-2 rounded-full border px-3 py-1.5 ${
                vm.selectedSpaceId === null ? "border-primary bg-primary/10" : "border-border"
              }`}
              onPress={() => vm.chooseSpace(null)}
            >
              <Text className="text-sm text-foreground">{t.allSpaces}</Text>
            </Pressable>
            {vm.spaces.map((space) => (
              <Pressable
                key={space.id}
                className={`mr-2 rounded-full border px-3 py-1.5 ${
                  vm.selectedSpaceId === space.id ? "border-primary bg-primary/10" : "border-border"
                }`}
                onPress={() => vm.chooseSpace(space.id)}
              >
                <Text className="text-sm text-foreground">{space.name}</Text>
              </Pressable>
            ))}
          </ScrollView>

          {vm.loading ? (
            <ActivityIndicator className="mt-6" />
          ) : vm.fiches.length === 0 ? (
            <Text className="mt-6 text-center text-sm text-muted-foreground">{t.noFiches}</Text>
          ) : (
            vm.fiches.map((item) => (
              <Pressable
                key={item.id}
                className="mt-3 rounded-2xl border border-border bg-card p-4 active:opacity-80"
                onPress={() => void vm.openFiche(item.id)}
              >
                <Text className="text-base font-semibold text-foreground">{item.title}</Text>
                <Text className="mt-0.5 text-xs text-muted-foreground">
                  {item.spaceName} · {format(t.stepCount, { count: item.stepCount })}
                </Text>
                {item.description ? (
                  <Text className="mt-1 text-sm text-muted-foreground" numberOfLines={2}>
                    {item.description}
                  </Text>
                ) : null}
              </Pressable>
            ))
          )}
        </ScrollView>
      ) : null}

      {vm.mode === "scan" ? (
        <View className="flex-1 bg-black">
          {permission?.granted ? (
            <CameraView
              style={{ flex: 1 }}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }: { data: string }) => void vm.handleQrScan(data)}
            />
          ) : (
            cameraPermissionBlock
          )}
          <View className="absolute left-0 right-0 top-0 flex-row items-center justify-between p-4">
            <Pressable className="rounded-lg bg-black/60 px-3 py-2" onPress={vm.backToSetup}>
              <Text className="text-sm font-semibold text-white">{t.cancel}</Text>
            </Pressable>
            <Text className="rounded-lg bg-black/60 px-3 py-2 text-sm text-white">{t.scanHint}</Text>
          </View>
          {vm.loading ? (
            <View className="absolute inset-0 items-center justify-center">
              <ActivityIndicator color="#fff" />
            </View>
          ) : null}
        </View>
      ) : null}

      {vm.mode === "recognize" ? (
        <View className="flex-1 bg-black">
          {permission?.granted ? (
            <CameraView ref={cameraRef} style={{ flex: 1 }} facing="back" />
          ) : (
            cameraPermissionBlock
          )}
          <View className="absolute bottom-0 left-0 right-0 gap-3 bg-black/60 p-4">
            <Text className="text-center text-sm text-white">{t.recognizeHint}</Text>
            <View className="flex-row justify-center gap-3">
              <Pressable className="rounded-xl bg-white/20 px-4 py-2" onPress={vm.backToSetup}>
                <Text className="text-sm font-semibold text-white">{t.cancel}</Text>
              </Pressable>
              <Pressable
                className="rounded-xl bg-white px-5 py-2 active:opacity-80"
                onPress={() => void captureRecognition()}
                disabled={vm.recognizing}
              >
                <Text className="text-sm font-semibold text-black">
                  {vm.recognizing ? t.recognizing : t.takePhoto}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {vm.mode === "assist" && vm.fiche ? (
        <View className="flex-1 bg-black">
          {permission?.granted ? (
            <CameraView ref={cameraRef} style={{ flex: 1 }} facing="back" />
          ) : null}
          <View className="absolute inset-0" pointerEvents="box-none">
            {vm.markers.map((marker) => {
              const active = marker.stepIndex === vm.activeStepIndex;
              return (
                <Pressable
                  key={marker.stepId}
                  className={`absolute items-center ${active ? "opacity-100" : "opacity-80"}`}
                  style={{ left: toPercent(marker.x), top: toPercent(marker.y) }}
                  onPress={() => vm.selectStep(marker.stepIndex)}
                >
                  <View
                    className={`h-9 w-9 items-center justify-center rounded-full border-2 ${
                      active ? "border-white bg-primary" : "border-white/70 bg-black/60"
                    }`}
                  >
                    <Text className="text-sm font-bold text-white">{marker.stepIndex + 1}</Text>
                  </View>
                  {active ? (
                    <Text className="mt-1 max-w-[120px] rounded bg-black/70 px-1.5 py-0.5 text-center text-[11px] text-white">
                      {marker.label}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </View>

          <View className="absolute left-0 right-0 top-0 flex-row items-center justify-between p-3">
            <Pressable className="rounded-lg bg-black/60 px-3 py-1.5" onPress={vm.backToSetup}>
              <Text className="text-sm font-semibold text-white">{t.back}</Text>
            </Pressable>
            <Text className="max-w-[55%] rounded-lg bg-black/60 px-3 py-1.5 text-sm font-semibold text-white" numberOfLines={1}>
              {vm.fiche.title}
            </Text>
            <Pressable className="rounded-lg bg-black/60 px-3 py-1.5" onPress={vm.openHistory}>
              <Text className="text-sm font-semibold text-white">{t.history}</Text>
            </Pressable>
          </View>

          <View className="absolute bottom-0 left-0 right-0 rounded-t-2xl bg-background p-4">
            <Text className="text-xs font-semibold text-muted-foreground">
              {format(t.stepOf, {
                n: vm.fiche.steps.length > 0 ? vm.activeStepIndex + 1 : 0,
                total: vm.fiche.steps.length,
              })}
            </Text>
            {vm.activeStep ? (
              <>
                <Text className="mt-1 text-lg font-bold text-foreground">{vm.activeStep.title}</Text>
                {vm.activeStep.instruction ? (
                  <Text className="mt-1 text-sm text-foreground">{vm.activeStep.instruction}</Text>
                ) : null}
                {vm.activeStep.warning ? (
                  <Text className="mt-2 rounded-xl bg-amber-100 px-3 py-2 text-sm text-amber-900">
                    ⚠ {vm.activeStep.warning}
                  </Text>
                ) : null}
              </>
            ) : null}

            {vm.evidence ? (
              <View className="mt-2 rounded-xl bg-muted p-2">
                {vm.evidence.found ? (
                  vm.evidence.passages.map((passage, index) => (
                    <View key={`${passage.documentId}-${passage.pageOrImageId}-${index}`} className="mb-2">
                      <Text className="text-xs font-semibold text-foreground">
                        {passage.documentTitle} · {passage.pageOrImageId}
                      </Text>
                      <Text className="text-xs text-muted-foreground" numberOfLines={2}>
                        {passage.excerpt}
                      </Text>
                      <Pressable
                        className="mt-1 self-start rounded-lg bg-primary px-2.5 py-1"
                        onPress={() => openProof(passage)}
                      >
                        <Text className="text-xs font-semibold text-[color:var(--primary-foreground)]">
                          {t.openProof}
                        </Text>
                      </Pressable>
                    </View>
                  ))
                ) : (
                  <Text className="text-xs text-muted-foreground">{t.noEvidence}</Text>
                )}
              </View>
            ) : null}

            <View className="mt-3 flex-row flex-wrap gap-2">
              <Pressable
                className="rounded-xl border border-border px-3 py-2"
                onPress={vm.previousStep}
                disabled={vm.activeStepIndex === 0}
              >
                <Text className="text-sm text-foreground">{t.previousStep}</Text>
              </Pressable>
              <Pressable
                className="rounded-xl border border-border px-3 py-2"
                onPress={vm.nextStep}
                disabled={vm.activeStepIndex >= vm.fiche.steps.length - 1}
              >
                <Text className="text-sm text-foreground">{t.nextStep}</Text>
              </Pressable>
              <Pressable
                className={`rounded-xl px-3 py-2 ${
                  vm.activeConfirmed ? "bg-emerald-600" : "bg-primary"
                }`}
                onPress={() => void vm.confirmActiveStep()}
              >
                <Text className="text-sm font-semibold text-white">
                  {vm.activeConfirmed ? t.confirmed : t.confirmStep}
                </Text>
              </Pressable>
              <Pressable
                className="rounded-xl border border-border px-3 py-2"
                onPress={() => void vm.loadEvidence()}
                disabled={vm.evidenceLoading}
              >
                <Text className="text-sm text-foreground">
                  {vm.evidenceLoading ? t.proofLoading : t.showProof}
                </Text>
              </Pressable>
              <Pressable
                className="rounded-xl border border-border px-3 py-2"
                onPress={() => void capturePhoto()}
                disabled={vm.photoBusy}
              >
                <Text className="text-sm text-foreground">
                  {vm.photoBusy ? t.photoTaking : t.takePhoto}
                </Text>
              </Pressable>
            </View>

            <View className="mt-3 flex-row items-center gap-2">
              <TextInput
                className="flex-1 rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground"
                placeholder={t.notePlaceholder}
                placeholderTextColor="#8a8a8a"
                value={vm.note}
                onChangeText={vm.setNote}
              />
              <Pressable
                className="rounded-xl bg-primary px-4 py-2"
                onPress={() => void vm.finishIntervention()}
                disabled={vm.saving}
              >
                <Text className="text-sm font-semibold text-[color:var(--primary-foreground)]">
                  {vm.saving ? t.saving : t.finish}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {vm.mode === "history" ? (
        <ScrollView className="flex-1" contentContainerStyle={{ padding: 16, paddingBottom: 32 }}>
          <View className="flex-row items-center justify-between">
            <Text className="text-2xl font-bold text-foreground">{t.historyTitle}</Text>
            <Pressable
              className="rounded-xl border border-border px-3 py-2"
              onPress={vm.backToSetup}
            >
              <Text className="text-sm font-semibold text-foreground">{t.back}</Text>
            </Pressable>
          </View>
          {vm.loading ? (
            <ActivityIndicator className="mt-6" />
          ) : vm.history.length === 0 ? (
            <Text className="mt-6 text-center text-sm text-muted-foreground">{t.historyEmpty}</Text>
          ) : (
            vm.history.map((item) => (
              <Pressable
                key={item.id}
                className="mt-3 rounded-2xl border border-border bg-card p-4 active:opacity-80"
                onPress={() => vm.openHistoryItem(item)}
              >
                <View className="flex-row items-center justify-between">
                  <Text className="flex-1 text-base font-semibold text-foreground">
                    {item.ficheTitle}
                  </Text>
                  <Text className="text-xs text-muted-foreground">{statusLabel(item.status)}</Text>
                </View>
                <Text className="mt-1 text-xs text-muted-foreground">
                  {formatDateTime(item.startedAt, locale)} ·{" "}
                  {format(t.confirmedCount, { count: item.confirmedSteps.length })}
                  {item.photoUrl ? ` · ${t.photo}` : ""}
                </Text>
              </Pressable>
            ))
          )}
        </ScrollView>
      ) : null}

      {vm.mode === "historyDetail" && vm.historyDetail ? (
        <ScrollView className="flex-1" contentContainerStyle={{ padding: 16, paddingBottom: 32 }}>
          <View className="flex-row items-center justify-between">
            <Text className="flex-1 text-xl font-bold text-foreground">
              {vm.historyDetail.ficheTitle}
            </Text>
            <Pressable
              className="rounded-xl border border-border px-3 py-2"
              onPress={vm.closeHistoryDetail}
            >
              <Text className="text-sm font-semibold text-foreground">{t.close}</Text>
            </Pressable>
          </View>
          <Text className="mt-1 text-xs text-muted-foreground">
            {statusLabel(vm.historyDetail.status)} · {formatDateTime(vm.historyDetail.startedAt, locale)}
          </Text>

          <Text className="mt-4 text-sm font-semibold text-foreground">{t.confirmedStepsTitle}</Text>
          {vm.historyDetail.confirmedSteps.length === 0 ? (
            <Text className="mt-1 text-sm text-muted-foreground">{t.noConfirmedSteps}</Text>
          ) : (
            vm.historyDetail.confirmedSteps.map((step, index) => (
              <Text key={step.stepId} className="mt-1 text-sm text-foreground">
                {index + 1}. {step.title}
              </Text>
            ))
          )}

          {vm.historyDetail.note ? (
            <>
              <Text className="mt-4 text-sm font-semibold text-foreground">{t.noteTitle}</Text>
              <Text className="mt-1 text-sm text-foreground">{vm.historyDetail.note}</Text>
            </>
          ) : null}

          <Text className="mt-4 text-sm font-semibold text-foreground">{t.photoTitle}</Text>
          {vm.historyDetail.photoUrl ? (
            <View className="relative mt-2 overflow-hidden rounded-2xl border border-border">
              <AuthenticatedPhoto
                uri={fullMediaUrl(vm.historyDetail.photoUrl) ?? ""}
                token={token}
              />
              {vm.historyDetail.photoAnnotations.map((annotation, index) => (
                <View
                  key={`${annotation.label}-${index}`}
                  className="absolute rounded bg-black/70 px-1.5 py-0.5"
                  style={{ left: toPercent(annotation.x), top: toPercent(annotation.y) }}
                >
                  <Text className="text-[10px] font-semibold text-white">
                    {annotation.label || "•"}
                  </Text>
                </View>
              ))}
            </View>
          ) : (
            <Text className="mt-1 text-sm text-muted-foreground">{t.noPhoto}</Text>
          )}
        </ScrollView>
      ) : null}
    </SafeAreaView>
  );
}
