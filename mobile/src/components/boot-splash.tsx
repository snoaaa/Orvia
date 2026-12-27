import { ActivityIndicator, View } from "react-native";
import { useCSSVariable } from "uniwind";

/**
 * Full-screen loading state shown while the stored session is restored (#132), before any route
 * (chat / login) is mounted. Theme-aware: same background + foreground as the rest of the app.
 */
export function BootSplash() {
  const foreground = useCSSVariable("--app-foreground");

  return (
    <View className="flex-1 items-center justify-center bg-background">
      <ActivityIndicator size="large" color={foreground} />
    </View>
  );
}
