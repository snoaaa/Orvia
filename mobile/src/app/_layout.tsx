import { DrawerContent } from "@/components/drawer-content";
import { DrawerLayout } from "@/components/drawer-layout";
import "@/global.css";
import { useI18n } from "@/i18n";
import { AppProviders } from "@/providers";
import { useAppTheme } from "@/theme";
import { useSystemBackgroundColor } from "@/utils/use-system-background-color";
import { useDrawer } from "@/view-models";
import { Stack, usePathname, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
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
      <RootDrawer />
      <AppStatusBar />
    </AppProviders>
  );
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
  const { isOpen, openDrawer, closeDrawer } = useDrawer();

  useSystemBackgroundColor();

  // Sign-in screen (#132): full-screen, without the drawer shell. Temporary until the auth
  // logic decides the initial route; the login screen is the only route outside the drawer.
  if (pathname === "/login") {
    return <StackLayout />;
  }

  return (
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
            router.push(path);
          }}
        />
      }
    >
      <StackLayout />
    </DrawerLayout>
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
