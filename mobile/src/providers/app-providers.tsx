import { I18nProvider } from "@/i18n";
import { AppThemeProvider } from "@/theme";
import { AppSessionProvider } from "@/view-models/app-session-context";
import { DrawerProvider } from "@/view-models/drawer-context";
import { ModelProvider } from "@/view-models/model-context";
import { NetworkProvider } from "@/view-models/network-context";
import { PendingQuestionsProvider } from "@/view-models/pending-questions-context";
import { SharedPdfProvider } from "@/view-models/shared-pdf-context";
import type { ReactNode } from "react";

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <AppThemeProvider>
      <I18nProvider>
        <NetworkProvider>
          <AppSessionProvider>
            <PendingQuestionsProvider>
              <SharedPdfProvider>
                <ModelProvider>
                  <DrawerProvider>{children}</DrawerProvider>
                </ModelProvider>
              </SharedPdfProvider>
            </PendingQuestionsProvider>
          </AppSessionProvider>
        </NetworkProvider>
      </I18nProvider>
    </AppThemeProvider>
  );
}
