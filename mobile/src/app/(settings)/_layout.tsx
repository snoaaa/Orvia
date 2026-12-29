import { useI18n } from "@/i18n";
import * as Application from "expo-application";
import { Stack, useRouter } from "expo-router";
import { Platform } from "react-native";
import { useCSSVariable } from "uniwind";

const GLASS = Platform.OS === "ios";

export default function SettingsLayout() {
  const router = useRouter();
  const { translations } = useI18n();

  const appForeground = useCSSVariable("--app-foreground") as string;
  const appBackground = useCSSVariable("--app-background") as string;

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
          headerLeft: () => null,
        }}
      >
        <Stack.Toolbar placement="left">
          <Stack.Toolbar.Button icon="xmark" onPress={() => router.back()} />
        </Stack.Toolbar>
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Menu icon="info.circle">
            <Stack.Toolbar.MenuAction icon={"app"}>
              {`${Application.applicationName} v${Application.nativeApplicationVersion} (${Application.nativeBuildVersion})`}
            </Stack.Toolbar.MenuAction>
            <Stack.Toolbar.Menu inline>
              <Stack.Toolbar.MenuAction icon="doc.text">
                {translations.settings.acceptableUsePolicy}
              </Stack.Toolbar.MenuAction>
              <Stack.Toolbar.MenuAction icon="arrow.up.forward.square">
                {translations.settings.consumerTerms}
              </Stack.Toolbar.MenuAction>
              <Stack.Toolbar.MenuAction icon="arrow.up.forward.square">
                {translations.settings.privacyPolicy}
              </Stack.Toolbar.MenuAction>
            </Stack.Toolbar.Menu>
            <Stack.Toolbar.MenuAction icon="arrow.up.forward.square">
              {translations.settings.helpSupport}
            </Stack.Toolbar.MenuAction>
          </Stack.Toolbar.Menu>
        </Stack.Toolbar>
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
