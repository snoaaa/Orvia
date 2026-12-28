import { GoogleIcon } from "@/components/auth/google-icon";
import { useI18n } from "@/i18n";
import { cn } from "@/utils/tailwind";
import { ActivityIndicator, Pressable, Text } from "react-native";
import { useCSSVariable } from "uniwind";

export interface GoogleSignInButtonProps {
  /** Overrides the localized default label ("Se connecter avec Google"). */
  label?: string;
  onPress?: () => void;
  /** Shows a spinner and the "Connexion…" label while the Google flow / API call runs. */
  loading?: boolean;
  disabled?: boolean;
  className?: string;
}

/**
 * The app's single sign-in action (#132): a theme-aware Google-branded button.
 * Built for reuse so any future auth screen (expired session, re-auth) shares the same control.
 */
export function GoogleSignInButton({
  label,
  onPress,
  loading = false,
  disabled = false,
  className,
}: GoogleSignInButtonProps) {
  const { translations } = useI18n();
  const foreground = useCSSVariable("--app-foreground");
  const text = label ?? (loading ? translations.auth.signingIn : translations.auth.continueWithGoogle);
  const isDisabled = disabled || loading;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      onPress={onPress}
      disabled={isDisabled}
      className={cn(
        "h-14 w-full flex-row items-center justify-center gap-3 rounded-2xl border border-border bg-card px-5 active:opacity-80",
        isDisabled && "opacity-60",
        className,
      )}
    >
      {loading ? (
        <ActivityIndicator size="small" color={foreground} />
      ) : (
        <GoogleIcon size={20} />
      )}
      <Text className="text-[16px] font-medium text-foreground">{text}</Text>
    </Pressable>
  );
}
