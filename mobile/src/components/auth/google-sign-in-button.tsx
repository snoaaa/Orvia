import { GoogleIcon } from "@/components/auth/google-icon";
import { useI18n } from "@/i18n";
import { cn } from "@/utils/tailwind";
import { Pressable, Text } from "react-native";

export interface GoogleSignInButtonProps {
  /** Overrides the localized default label ("Continuer avec Google"). */
  label?: string;
  /** Handler to wire to the Google OAuth flow; omitted on the presentation-only screen. */
  onPress?: () => void;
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
  disabled = false,
  className,
}: GoogleSignInButtonProps) {
  const { translations } = useI18n();
  const text = label ?? translations.auth.continueWithGoogle;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      onPress={onPress}
      disabled={disabled}
      className={cn(
        "h-14 w-full flex-row items-center justify-center gap-3 rounded-2xl border border-border bg-card px-5 active:opacity-80",
        disabled && "opacity-50",
        className,
      )}
    >
      <GoogleIcon size={20} />
      <Text className="text-[16px] font-medium text-foreground">{text}</Text>
    </Pressable>
  );
}
