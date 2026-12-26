import { FloatingBrandLogo } from "@/components/auth/floating-brand-logo";
import { GoogleSignInButton } from "@/components/auth/google-sign-in-button";
import { SafeAreaView } from "@/components/tw";
import { useI18n } from "@/i18n";
import { Text, View } from "react-native";

// Orvia logo taken from the web portal (web/public/assets/images/logo.png, transparent PNG, tinted
// with the theme foreground by FloatingBrandLogo).
const ORVIA_LOGO = require("../../../assets/images/orvia-logo.png");

/**
 * Sign-in screen (#132): "Continue with Google" is the only way in, as decided for the mobile app.
 * Presentation only for now: no OAuth flow, no navigation guard — the template shows the screen and
 * GoogleSignInButton is rendered without a handler.
 */
export function LoginView() {
  const { translations } = useI18n();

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
            {translations.auth.signInWithGoogle}
          </Text>
          <GoogleSignInButton />
          <Text className="mt-4 text-center text-[13px] leading-5 text-muted-foreground">
            {translations.auth.schoolAccountsOnly}
          </Text>
        </View>
      </View>
    </SafeAreaView>
  );
}
