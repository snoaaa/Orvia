import { BootSplash } from "@/components/boot-splash";
import { DrawerContent } from "@/components/drawer-content";
import { DrawerLayout } from "@/components/drawer-layout";
import { OfflineBanner } from "@/components/offline-banner";
import { ShareReceiver } from "@/components/share-receiver";
import "@/global.css";
import { useI18n } from "@/i18n";
import { AppProviders } from "@/providers";
import { useAppTheme } from "@/theme";
import { useSystemBackgroundColor } from "@/utils/use-system-background-color";
import { useAppSession, useDrawer } from "@/view-models";
import { Stack, usePathname, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { Platform } from "react-native";
import { useCSSVariable } from "uniwind";

const GLASS = Platform.OS === "ios";
const IS_ANDROID = process.env.EXPO_OS === "android";

export const unstable_settings = {
  anchor: "index",
};

export default function RootLayout() {
  return (
    <AppProviders>
      <RootNavigator />
      {/* Share target (#136): a PDF shared from another app. Android only; iOS and web do nothing. */}
      {IS_ANDROID ? <ShareReceiver /> : null}
      <AppStatusBar />
    </AppProviders>
  );
}

/**
 * Session gate (#132): nothing is routed while the stored session is being restored (splash),
 * then an unauthenticated session is sent to the sign-in screen and an authenticated one to the
 * app home. `index.tsx` and `login.tsx` also redirect on their own so the switch is immediate
 * when the sign-in state changes.
 */
function RootNavigator() {
  const router = useRouter();
  const pathname = usePathname();
  const { isReady, isAuthenticated } = useAppSession();

  useEffect(() => {
    if (!isReady) return;
    if (!isAuthenticated && pathname !== "/login") {
      if (router.canDismiss()) {
        router.dismissAll();
      }
      router.replace("/login");
    } else if (isAuthenticated && pathname === "/login") {
      router.replace("/");
    }
  }, [isReady, isAuthenticated, pathname, router]);

  if (!isReady) {
    return <BootSplash />;
  }

  return <RootDrawer />;
}

function AppStatusBar() {
  const { themePreference, resolvedScheme } = useAppTheme();
  if (process.env.EXPO_OS === "ios") return null;
  const style =
    themePreference === "system"
      ? "auto"
      : resolvedScheme === "dark"
        ? "light"
        : "dark";
  return <StatusBar style={style} />;
}

function RootDrawer() {
  const router = useRouter();
  const pathname = usePathname();
  const { isAuthenticated } = useAppSession();
  const { isOpen, openDrawer, closeDrawer } = useDrawer();

  useSystemBackgroundColor();

  // Sign-in screen (#132): full-screen, without the drawer shell — no swipe drawer before login.
  if (!isAuthenticated || pathname === "/login") {
    return <StackLayout />;
  }

  return (
    <>
    <DrawerLayout
      open={isOpen}
      onOpen={openDrawer}
      onClose={closeDrawer}
      drawerContent={
        <DrawerContent
          onNavigate={(path) => {
            closeDrawer();
            router.replace(path, { withAnchor: true });
          }}
          onOpenModal={(path) => {
            closeDrawer();
            // The settings group has its own anchor: its profile opens above Settings.
            router.push(path, { withAnchor: path === "/(settings)/profile" });
          }}
        />
      }
    >
      <StackLayout />
    </DrawerLayout>
    <OfflineBanner variant="floating" />
    </>
  );
}

function StackLayout() {
  const { translations } = useI18n();
  const appForeground = useCSSVariable("--app-foreground") as string;
  const appBackground = useCSSVariable("--app-background") as string;

  return (
    <Stack
      screenOptions={{
        headerTransparent: GLASS,
        headerBackButtonDisplayMode: GLASS ? "minimal" : "default",
        headerTintColor: appForeground,
        headerShadowVisible: IS_ANDROID ? false : undefined,
        headerStyle: IS_ANDROID
          ? {
              backgroundColor: appBackground,
            }
          : undefined,
      }}
    >
      <Stack.Screen
        name="login"
        options={{
          // Sign-in screen (#132): full-screen, no header/back chrome.
          headerShown: false,
          animation: "fade",
          gestureEnabled: false,
        }}
      />

      <Stack.Screen
        name="index"
        dangerouslySingular
        options={{
          title: translations.nav.chat,
          animation: "none",
          gestureEnabled: false,
        }}
      />

      <Stack.Screen
        name="chats"
        options={{
          title: translations.nav.chats,
          animation: "none",
          headerLargeTitleShadowVisible: false,
          gestureEnabled: false,
        }}
      />

      <Stack.Screen
        name="spaces"
        options={{
          title: translations.nav.spaces,
          animation: "none",
          gestureEnabled: false,
          headerTransparent: false,
          headerShadowVisible: false,
          headerStyle: {
            backgroundColor: appBackground,
          },
        }}
      />

      <Stack.Screen
        name="ar"
        options={{
          title: translations.nav.ar,
          animation: "none",
          gestureEnabled: false,
          headerTransparent: false,
          headerShadowVisible: false,
          headerStyle: {
            backgroundColor: appBackground,
          },
        }}
      />

      <Stack.Screen
        name="attachments"
        options={{
          title: translations.nav.attachments,
          presentation: "formSheet",
          sheetAllowedDetents: [0.55],
          // following https://m3.material.io/components/bottom-sheets/specs
          sheetCornerRadius: IS_ANDROID ? 28 : undefined,
          sheetGrabberVisible: true,
          headerTransparent: GLASS,
          headerLargeTitleShadowVisible: false,
        }}
      />

      <Stack.Screen
        name="model-picker"
        options={{
          title: translations.nav.modelPicker,
          presentation: "formSheet",
          sheetAllowedDetents: "fitToContents",
          sheetCornerRadius: IS_ANDROID ? 28 : undefined,
          sheetGrabberVisible: true,
          headerTransparent: GLASS,
          headerLargeTitleShadowVisible: false,
        }}
      />

      <Stack.Screen
        name="(settings)"
        options={{
          presentation: IS_ANDROID ? undefined : "modal",
          headerShown: false,
        }}
      />

      <Stack.Screen
        name="(documents)/documents"
        options={{
          title: translations.nav.documents,
          headerTransparent: false,
          headerShadowVisible: false,
          headerStyle: {
            backgroundColor: appBackground,
          },
        }}
      />

      <Stack.Screen
        name="search"
        options={{
          title: translations.nav.search,
          headerTransparent: false,
          headerShadowVisible: false,
          headerStyle: {
            backgroundColor: appBackground,
          },
        }}
      />

      <Stack.Screen
        name="documents/[id]"
        options={{
          title: translations.viewer.titleFallback,
          headerTransparent: false,
          headerShadowVisible: false,
          headerStyle: {
            backgroundColor: appBackground,
          },
        }}
      />
    </Stack>
  );
}
