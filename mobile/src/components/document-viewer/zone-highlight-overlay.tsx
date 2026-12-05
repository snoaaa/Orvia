import type { CitationZone } from "@/models/document";
import { useEffect } from "react";
import { Text, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";

interface ZoneHighlightOverlayProps {
  zone: CitationZone;
  marker?: number | null;
  focusSequence?: number;
}

/**
 * Draws a translucent highlight box over a page or image using fractional
 * coordinates (`0..1` from top-left) so it stays aligned at any size.
 */
export function ZoneHighlightOverlay({
  zone,
  marker,
  focusSequence = 0,
}: ZoneHighlightOverlayProps) {
  const pulse = useSharedValue(1);

  useEffect(() => {
    pulse.value = withSequence(
      withTiming(1.025, { duration: 180 }),
      withTiming(1, { duration: 240 }),
    );
  }, [focusSequence, pulse]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pulse.value }],
  }));

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: "absolute",
          left: `${zone.x * 100}%`,
          top: `${zone.y * 100}%`,
          width: `${zone.width * 100}%`,
          height: `${zone.height * 100}%`,
          backgroundColor: "rgba(245, 158, 11, 0.20)",
          borderColor: "rgba(217, 119, 6, 0.88)",
          borderWidth: 1.5,
          borderRadius: 5,
        },
        animatedStyle,
      ]}
    >
      {marker !== null && marker !== undefined && (
        <View
          style={{
            position: "absolute",
            top: zone.y < 0.04 ? 2 : -11,
            left: zone.x < 0.03 ? 2 : -2,
            backgroundColor: "#D97706",
            borderRadius: 6,
            paddingHorizontal: 5,
            paddingVertical: 1,
          }}
        >
          <Text className="text-[10px] font-semibold text-white">
            {marker}
          </Text>
        </View>
      )}
    </Animated.View>
  );
}
