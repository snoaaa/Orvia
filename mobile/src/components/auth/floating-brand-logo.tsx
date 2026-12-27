import { Image } from "@/components/tw";
import { useEffect, type ComponentProps } from "react";
import { Text } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { useCSSVariable } from "uniwind";

type LogoSource = ComponentProps<typeof Image>["source"];

export interface FloatingBrandLogoProps {
  source: LogoSource;
  slogan: string;
  /** Vertical travel in pixels, up from the resting position. */
  amplitude?: number;
  /** Duration of one way of the float, in milliseconds. */
  duration?: number;
  className?: string;
}

/**
 * The Orvia brand block for the sign-in screen (#132): the web logo, tinted with the current theme
 * foreground so it stays legible in light and dark mode, with a small slogan underneath. The block
 * floats gently up and down above the sign-in action.
 */
export function FloatingBrandLogo({
  source,
  slogan,
  amplitude = 8,
  duration = 1600,
  className,
}: FloatingBrandLogoProps) {
  const foreground = useCSSVariable("--app-foreground") as string;
  const offset = useSharedValue(0);

  useEffect(() => {
    offset.value = withRepeat(
      withTiming(-amplitude, { duration, easing: Easing.inOut(Easing.quad) }),
      -1,
      true,
    );
    return () => cancelAnimation(offset);
  }, [amplitude, duration, offset]);

  const floatStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: offset.value }],
  }));

  return (
    <Animated.View className={className} style={floatStyle}>
      <Image
        source={source}
        tintColor={foreground}
        contentFit="contain"
        accessibilityRole="image"
        accessibilityLabel="Orvia"
        className="h-[110px] w-[206px]"
      />
      <Text className="mt-3 text-center text-[15px] text-muted-foreground">
        {slogan}
      </Text>
    </Animated.View>
  );
}
