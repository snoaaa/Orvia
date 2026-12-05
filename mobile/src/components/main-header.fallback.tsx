import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { useDrawer, useModel } from "@/view-models";
import { Link, Stack, useRouter } from "expo-router";
import { ChevronDown, Glasses, Menu } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";

function HeaderTitleMenu() {
  const { models, selectedModel, extendedThinking } = useModel();
  const { translations } = useI18n();
  const selected = models.find((m) => m.id === selectedModel);
  const subtitle = extendedThinking ? translations.chat.extendedSubtitle : undefined;

  return (
    <Link href="/model-picker" asChild>
      <Pressable
        accessibilityRole="button"
        className="px-2 py-1 rounded-md active:bg-muted flex-col items-center self-center"
      >
        <View className="flex-row items-center gap-1">
          <Text className="text-[17px] font-semibold text-foreground">
            {selected?.label ?? translations.chat.modelFallback}
          </Text>
          <Icon icon={ChevronDown} className="w-3 h-3 text-foreground" />
        </View>
        {subtitle && (
          <Text className="text-[12px] text-muted-foreground">{subtitle}</Text>
        )}
      </Pressable>
    </Link>
  );
}

export function MainHeader() {
  const { openDrawer } = useDrawer();
  const { translations } = useI18n();
  const router = useRouter();

  return (
    <>
      {process.env.EXPO_OS === "ios" ? (
        <Stack.Toolbar placement="left">
          <Stack.Toolbar.Button icon="list.bullet" onPress={openDrawer} />
        </Stack.Toolbar>
      ) : (
        // TODO: Migrate to unified Toolbar support for Android in SDK 56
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
      )}

      <Stack.Screen.Title asChild>
        <HeaderTitleMenu />
      </Stack.Screen.Title>

      {process.env.EXPO_OS === "ios" ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button
            icon="eyeglasses"
            onPress={() => router.push("/documents")}
          />
        </Stack.Toolbar>
      ) : (
        // TODO: Migrate to unified Toolbar support for Android in SDK 56
        <Stack.Toolbar placement="right" asChild>
          <Pressable
            onPress={() => router.push("/documents")}
            accessibilityLabel={translations.nav.readerLabel}
            accessibilityRole="button"
            className="p-2 -mr-1 active:opacity-60"
          >
            <Icon icon={Glasses} className="w-6 h-6 text-foreground" />
          </Pressable>
        </Stack.Toolbar>
      )}
    </>
  );
}
