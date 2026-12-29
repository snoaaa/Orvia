import { useI18n } from "@/i18n";
import { useNetwork } from "@/view-models/network-context";
import { useRouter } from "expo-router";
import { WifiOff } from "lucide-react-native";
import { useEffect, useRef } from "react";
import { AccessibilityInfo, Platform, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * Banner shown while the API is unreachable (#290). It follows the real network state, tells what is still
 * available and links to Offline spaces. `bar` sits in the page flow (web shell); `floating` is a pill laid
 * over the top of the native screens, below the navigation header.
 */
export function OfflineBanner({ variant }: { variant: "bar" | "floating" }) {
  const { translations } = useI18n();
  const { status, isOffline } = useNetwork();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const previous = useRef(status);

  // Announce each change once for screen readers (the visible banner is also a live region on web).
  useEffect(() => {
    const before = previous.current;
    previous.current = status;
    if (status === before || Platform.OS === "web") return;
    if (status === "offline") {
      AccessibilityInfo.announceForAccessibility(translations.network.announceOffline);
    } else if (status === "online" && before === "offline") {
      AccessibilityInfo.announceForAccessibility(translations.network.announceOnline);
    }
  }, [status, translations]);

  if (!isOffline) return null;

  const content = (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className={
        variant === "bar"
          ? "flex-row items-center gap-2 bg-muted px-4 py-2"
          : "flex-row items-center gap-2 rounded-full border border-border bg-muted px-4 py-2 shadow-sm"
      }
    >
      <WifiOff size={16} strokeWidth={1.75} color="#8a8a8a" />
      <Text className="flex-1 text-[13px] leading-[18px] text-foreground">
        <Text className="font-semibold">{translations.network.bannerTitle}</Text>
        {" — "}
        {translations.network.bannerMessage}
      </Text>
      {Platform.OS !== "web" ? (
        <Pressable
          accessibilityRole="link"
          onPress={() => router.push("/(settings)/offline")}
          hitSlop={8}
        >
          <Text className="text-[13px] font-medium text-foreground underline">
            {translations.network.bannerLink}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );

  if (variant === "bar") return content;

  const headerOffset = Platform.OS === "ios" ? 44 : 56;
  return (
    <View
      pointerEvents="box-none"
      style={{ position: "absolute", top: insets.top + headerOffset + 4, left: 12, right: 12, zIndex: 50 }}
    >
      {content}
    </View>
  );
}
