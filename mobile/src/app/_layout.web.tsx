import { BootSplash } from "@/components/boot-splash";
import { OfflineBanner } from "@/components/offline-banner";
import { Sidebar, SidebarToggle } from "@/components/sidebar";
import "@/global.css";
import { useI18n } from "@/i18n";
import { AppProviders } from "@/providers";
import { useAppSession } from "@/view-models";
import { Link, Slot, usePathname, useRouter } from "expo-router";
import { Glasses } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";

export default function RootLayout() {
  return (
    <AppProviders>
      <WebShell />
    </AppProviders>
  );
}

function WebShell() {
  const { translations } = useI18n();
  const router = useRouter();
  const pathname = usePathname();
  const { isReady, isAuthenticated } = useAppSession();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  // Same session gate as the native layout (#132).
  useEffect(() => {
    if (!isReady) return;
    if (!isAuthenticated && pathname !== "/login") {
      router.replace("/login");
    } else if (isAuthenticated && pathname === "/login") {
      router.replace("/");
    }
  }, [isReady, isAuthenticated, pathname, router]);

  if (!isReady) {
    return <BootSplash />;
  }

  // Sign-in screen (#132): full-screen, without the sidebar/header shell.
  if (!isAuthenticated || pathname === "/login") {
    return (
      <View className="flex h-dvh w-full bg-background">
        <Slot />
      </View>
    );
  }

  return (
    <View className="flex h-dvh w-full flex-row bg-sidebar">
      <Sidebar
        isOpen={sidebarOpen}
        onToggle={() => setSidebarOpen((v) => !v)}
        isCollapsed={sidebarCollapsed}
        onCollapse={() => setSidebarCollapsed((v) => !v)}
      />

      {/* Main content area */}
      <View className="flex flex-1 min-w-0 flex-col">
        {/* Chat header */}
        <View className="flex h-14 shrink-0 flex-row items-center gap-2 bg-sidebar px-3">
          {/* Mobile sidebar toggle only — desktop uses the collapsed rail */}
          <View className="md:hidden">
            <SidebarToggle onPress={() => setSidebarOpen(true)} />
          </View>

          <View className="ml-auto flex flex-row items-center gap-2">
            <Link href="/documents" asChild>
              <Pressable
                accessibilityLabel={translations.nav.readerLabel}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Glasses size={18} strokeWidth={1.75} />
              </Pressable>
            </Link>
            {/* Visibility / title area - right side */}
            <View className="hidden md:flex md:flex-row md:items-center md:gap-2">
              <Pressable className="flex h-8 flex-row items-center gap-1.5 rounded-lg bg-foreground px-4 hover:bg-foreground/90">
                <Text className="text-[13px] font-medium text-background">
                  {translations.nav.launchNow}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>

        <OfflineBanner variant="bar" />

        {/* Inset content panel */}
        <View className="flex flex-1 min-h-0 flex-col overflow-hidden bg-background md:rounded-tl-xl md:border-t md:border-l md:border-border/40">
          <Slot />
        </View>
      </View>
    </View>
  );
}
