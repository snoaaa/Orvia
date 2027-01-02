import { Icon } from "@/components/icon";
import { LEGAL_URLS } from "@/config/legal";
import { useI18n } from "@/i18n";
import * as Application from "expo-application";
import { Stack, useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { Info, X } from "lucide-react-native";
import { Alert, Platform, Pressable } from "react-native";
import { useCSSVariable } from "uniwind";

const GLASS = Platform.OS === "ios";
const IS_ANDROID = process.env.EXPO_OS === "android";

/** Opening the profile directly (drawer footer) keeps Settings underneath, so there is a way back. */
export const unstable_settings = {
  anchor: "settings",
};

function openPrivacyPolicy() {
  void WebBrowser.openBrowserAsync(LEGAL_URLS.privacyPolicy);
}

function openSupport() {
  void WebBrowser.openBrowserAsync(LEGAL_URLS.support);
}

export default function SettingsLayout() {
  const router = useRouter();
  const { translations } = useI18n();

  const appForeground = useCSSVariable("--app-foreground") as string;
  const appBackground = useCSSVariable("--app-background") as string;

  const appVersion = `${Application.applicationName} v${Application.nativeApplicationVersion} (${Application.nativeBuildVersion})`;

  const close = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/");
    }
  };

  const showAbout = () => {
    Alert.alert(
      appVersion,
      undefined,
      [
        { text: translations.settings.privacyPolicy, onPress: openPrivacyPolicy },
        { text: translations.settings.helpSupport, onPress: openSupport },
        { text: translations.settings.close, style: "cancel" },
      ],
      { cancelable: true },
    );
  };

  return (
    <Stack
      screenOptions={{
        headerTransparent: GLASS,
        headerLargeTitleShadowVisible: false,
        headerBackButtonDisplayMode: GLASS ? "minimal" : "default",
        headerTintColor: appForeground,
        headerShadowVisible: false,
        headerStyle: {
          backgroundColor: appBackground,
        },
      }}
    >
      <Stack.Screen
        name="settings"
        options={{
          title: translations.nav.settings,
          headerLeft: IS_ANDROID
            ? () => (
                <Pressable
                  onPress={close}
                  accessibilityLabel={translations.settings.close}
                  accessibilityRole="button"
                  className="p-2 -ml-1 mr-4 active:opacity-60"
                >
                  <Icon icon={X} className="w-6 h-6 text-foreground" />
                </Pressable>
              )
            : () => null,
          headerRight: IS_ANDROID
            ? () => (
                <Pressable
                  onPress={showAbout}
                  accessibilityLabel={translations.settings.about}
                  accessibilityRole="button"
                  className="p-2 active:opacity-60"
                >
                  <Icon icon={Info} className="w-5 h-5 text-foreground" />
                </Pressable>
              )
            : undefined,
        }}
      >
        {/* iOS only: on Android these toolbars need `@expo/ui`, which is not installed, and crash the app (#419). */}
        {GLASS ? (
          <Stack.Toolbar placement="left">
            <Stack.Toolbar.Button icon="xmark" onPress={close} />
          </Stack.Toolbar>
        ) : null}
        {GLASS ? (
          <Stack.Toolbar placement="right">
            <Stack.Toolbar.Menu icon="info.circle">
              <Stack.Toolbar.MenuAction icon={"app"}>
                {appVersion}
              </Stack.Toolbar.MenuAction>
              <Stack.Toolbar.MenuAction
                icon="arrow.up.forward.square"
                onPress={openPrivacyPolicy}
              >
                {translations.settings.privacyPolicy}
              </Stack.Toolbar.MenuAction>
              <Stack.Toolbar.MenuAction
                icon="arrow.up.forward.square"
                onPress={openSupport}
              >
                {translations.settings.helpSupport}
              </Stack.Toolbar.MenuAction>
            </Stack.Toolbar.Menu>
          </Stack.Toolbar>
        ) : null}
      </Stack.Screen>
      <Stack.Screen
        name="profile"
        options={{
          title: translations.nav.profile,
        }}
      />
      <Stack.Screen
        name="capabilities"
        options={{
          title: translations.nav.capabilities,
        }}
      />
      <Stack.Screen
        name="offline"
        options={{
          title: translations.nav.offlineSpaces,
        }}
      />
    </Stack>
  );
}
