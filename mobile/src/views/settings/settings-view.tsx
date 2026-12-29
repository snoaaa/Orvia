import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { PERMISSIONS } from "@/utils/permissions";
import { useAppSession, useSettingsViewModel } from "@/view-models";
import { Link } from "expo-router";
import type { LucideIcon } from "lucide-react-native";
import {
  Bell,
  ChevronRight,
  CircleDollarSign,
  CircleUser,
  CloudOff,
  Globe,
  LayoutGrid,
  Link2,
  LogOut,
  ShieldCheck,
  SlidersHorizontal,
  SunMoon,
  TrendingUp,
  Users,
  Vibrate,
} from "lucide-react-native";
import { Pressable, ScrollView, Switch, Text, View } from "react-native";

export function SettingsView() {
  const vm = useSettingsViewModel();
  const { translations } = useI18n();
  const { hasPermission } = useAppSession();

  return (
    <ScrollView
      className="flex-1 bg-background text-foreground"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="android:pb-safe"
    >
      {/* Email */}
      <View className="mx-5 mt-4 mb-5 bg-muted rounded-xl px-4 py-3 border-continuous">
        <Text selectable className="text-[15px] text-foreground">
          {vm.email}
        </Text>
      </View>

      {/* Account */}
      <SettingsRow
        icon={CircleUser}
        label={translations.settings.profile}
        href="/(settings)/profile"
      />
      <SettingsRow
        icon={CircleDollarSign}
        label={translations.settings.billing}
        detail={translations.settings.billingDetail}
      />
      <SettingsRow icon={TrendingUp} label={translations.settings.usage} />

      <SectionDivider />

      {/* Features */}
      <SettingsRow
        icon={SlidersHorizontal}
        label={translations.settings.capabilities}
        href="/(settings)/capabilities"
      />
      {hasPermission(PERMISSIONS.OFFLINE_SELECT) ? (
        <SettingsRow
          icon={CloudOff}
          label={translations.settings.offlineSpaces}
          href="/(settings)/offline"
        />
      ) : null}
      <SettingsRow
        icon={LayoutGrid}
        label={translations.settings.connectors}
      />
      <SettingsRow
        icon={Users}
        label={translations.settings.permissions}
      />

      <SectionDivider />

      {/* Preferences */}
      <SettingsRow
        icon={SunMoon}
        label={translations.settings.appearance}
        detail={vm.appearanceLabel}
        onPress={() => void vm.cycleAppearance()}
      />
      <SettingsRow
        icon={Globe}
        label={translations.settings.language}
        detail={vm.languageLabel}
        onPress={() => void vm.toggleLanguage()}
      />
      <SettingsRow
        icon={Bell}
        label={translations.settings.notifications}
      />
      <SettingsRow
        icon={ShieldCheck}
        label={translations.settings.privacy}
        onPress={vm.openPrivacyPolicy}
      />
      <SettingsRow
        icon={Link2}
        label={translations.settings.sharedLinks}
      />

      <SectionDivider />

      {/* Toggles */}
      <SettingsToggleRow
        icon={Vibrate}
        label={translations.settings.hapticFeedback}
        value={vm.hapticFeedback}
        onValueChange={vm.setHapticFeedback}
      />

      <SectionDivider />

      {/* Log out */}
      <Pressable
        onPress={() => void vm.signOut()}
        className="flex-row items-center px-5 py-3.5 gap-4 active:bg-muted"
      >
        <Icon icon={LogOut} className="w-5 h-5 text-foreground" />
        <Text className="text-[17px] text-foreground">
          {translations.settings.logOut}
        </Text>
      </Pressable>
    </ScrollView>
  );
}

function SectionDivider() {
  return <View className="h-px bg-border mx-5" />;
}

function SettingsRow({
  icon,
  label,
  detail,
  href,
  onPress,
}: {
  icon: LucideIcon;
  label: string;
  detail?: string;
  href?: string;
  onPress?: () => void;
}) {
  const content = (
    <View className="flex-row items-center px-5 py-3.5 gap-4 active:bg-muted">
      <Icon icon={icon} className="w-5 h-5 text-foreground" />
      <Text className="flex-1 text-[17px] text-foreground">{label}</Text>
      {detail && (
        <Text className="text-[15px] text-muted-foreground">{detail}</Text>
      )}
      <Icon icon={ChevronRight} className="w-3.5 h-3.5 text-muted-foreground" />
    </View>
  );

  if (href) {
    return (
      <Link href={href as any} asChild>
        <Pressable>{content}</Pressable>
      </Link>
    );
  }

  return <Pressable onPress={onPress}>{content}</Pressable>;
}

function SettingsToggleRow({
  icon,
  label,
  value,
  onValueChange,
}: {
  icon: LucideIcon;
  label: string;
  value: boolean;
  onValueChange: (v: boolean) => void;
}) {
  return (
    <View className="flex-row items-center px-5 py-3 gap-4">
      <Icon icon={icon} className="w-5 h-5 text-foreground" />
      <Text className="flex-1 text-[17px] text-foreground">{label}</Text>
      <Switch value={value} onValueChange={onValueChange} />
    </View>
  );
}
