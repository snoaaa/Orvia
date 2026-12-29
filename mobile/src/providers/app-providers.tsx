import { I18nProvider } from "@/i18n";
import { AppThemeProvider } from "@/theme";
import { AppSessionProvider } from "@/view-models/app-session-context";
import { DrawerProvider } from "@/view-models/drawer-context";
import { ModelProvider } from "@/view-models/model-context";
import { NetworkProvider } from "@/view-models/network-context";
import type { ReactNode } from "react";

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <AppThemeProvider>
      <I18nProvider>
        <NetworkProvider>
          <AppSessionProvider>
            <ModelProvider>
              <DrawerProvider>{children}</DrawerProvider>
            </ModelProvider>
          </AppSessionProvider>
        </NetworkProvider>
      </I18nProvider>
    </AppThemeProvider>
  );
}
