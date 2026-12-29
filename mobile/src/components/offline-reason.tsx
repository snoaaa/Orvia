import { Icon } from "@/components/icon";
import { WifiOff } from "lucide-react-native";
import { Text, View } from "react-native";

/** Visible explanation of a control disabled because the app is offline (#290): readable text, not only a hint. */
export function OfflineReason({ reason, className }: { reason: string | null; className?: string }) {
  if (!reason) return null;
  return (
    <View
      accessibilityLiveRegion="polite"
      className={`flex-row items-center gap-1.5 px-3 py-1 ${className ?? ""}`}
    >
      <Icon icon={WifiOff} className="h-3.5 w-3.5 text-muted-foreground" />
      <Text className="flex-1 text-[12px] leading-4 text-muted-foreground">{reason}</Text>
    </View>
  );
}
