import { FloatingBrandLogo } from "@/components/auth/floating-brand-logo";
import { GoogleSignInButton } from "@/components/auth/google-sign-in-button";
import { SafeAreaView } from "@/components/tw";
import { useI18n } from "@/i18n";
import { useLoginViewModel } from "@/view-models";
import { Pressable, Text, View } from "react-native";

// Orvia logo taken from the web portal (web/public/assets/images/logo.png, transparent PNG, tinted
// with the theme foreground by FloatingBrandLogo).
const ORVIA_LOGO = require("../../../assets/images/orvia-logo.png");

/**
 * Sign-in screen (#132): signing in with a Google account is the only way in, for the mobile
 * users (staff, students, guests). Admin accounts are web-only (email + password).
 */
export function LoginView() {
  const { translations } = useI18n();
  const { isSigningIn, error, notice, signIn, devEmail, signInAsDev } = useLoginViewModel();
  // A session ended by the API (e.g. account suspended, #134) takes precedence over a fresh
  // sign-in error so the user always sees the explanation for being signed out.
  const message = notice ?? error;

  return (
    <SafeAreaView className="flex-1 bg-background" edges={["top", "bottom"]}>
      <View className="flex-1 justify-center px-6">
        {/* Brand block in the middle of the screen: logo + slogan, floating up and down */}
        <View className="items-center">
          <FloatingBrandLogo
            source={ORVIA_LOGO}
            slogan={translations.auth.slogan}
          />
        </View>

        {/* The only sign-in method: a Google account */}
        <View className="mt-16 w-full max-w-[380px] self-center">
          <Text className="mb-5 text-center text-[16px] font-medium text-foreground">
            {translations.auth.signInWithEmail}
          </Text>
          <GoogleSignInButton
            onPress={() => void signIn()}
            loading={isSigningIn}
          />
          {devEmail ? (
            <Pressable
              accessibilityRole="button"
              disabled={isSigningIn}
              onPress={() => void signInAsDev()}
              className="mt-3 items-center rounded-xl border border-dashed border-border px-4 py-2 active:opacity-80"
            >
              <Text className="text-[13px] text-muted-foreground">
                {translations.auth.devSignIn.replace("{email}", devEmail)}
              </Text>
            </Pressable>
          ) : null}
          {message ? (
            <Text
              accessibilityRole="alert"
              className="mt-3 text-center text-[13px] leading-5 text-red-500"
            >
              {message}
            </Text>
          ) : null}
          <Text className="mt-4 text-center text-[13px] leading-5 text-muted-foreground">
            {translations.auth.schoolAccountsOnly}
          </Text>
        </View>
      </View>
    </SafeAreaView>
  );
}
