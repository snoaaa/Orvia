/* eslint-disable react-hooks/immutability */
"use no memo";

import type { CitationZone } from "@/models/document";
import { viewerFailure, type ViewerFailure } from "@/utils/viewer-errors";
import { Image } from "expo-image";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, type LayoutChangeEvent, View } from "react-native";
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { ZoneHighlightOverlay } from "./zone-highlight-overlay";

interface ZoomableImageViewerProps {
  uri: string;
  headers?: Record<string, string>;
  zone: CitationZone | null;
  marker?: number | null;
  zoomScale: number;
  focusSequence: number;
  onZoomChange: (scale: number) => void;
  onRenderError: (failure: ViewerFailure) => void;
}

const SPRING_CONFIG = { damping: 20, stiffness: 220, mass: 0.8 };

export function ZoomableImageViewer({
  uri,
  headers,
  zone,
  marker,
  zoomScale,
  focusSequence,
  onZoomChange,
  onRenderError,
}: ZoomableImageViewerProps) {
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [loaded, setLoaded] = useState(false);

  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);
  const lastHandledFocusRef = useRef(focusSequence);

  const padding = 24;
  const maxWidth = Math.max(0, containerSize.width - padding);
  const maxHeight = Math.max(0, containerSize.height - padding);

  let fittedWidth = maxWidth;
  let fittedHeight = maxHeight;
  if (naturalSize.width > 0 && naturalSize.height > 0 && maxWidth > 0 && maxHeight > 0) {
    const ratio = Math.min(maxWidth / naturalSize.width, maxHeight / naturalSize.height);
    fittedWidth = naturalSize.width * ratio;
    fittedHeight = naturalSize.height * ratio;
  }

  useEffect(() => {
    if (Math.abs(savedScale.value - zoomScale) < 0.01) return;
    scale.value = withTiming(zoomScale, { duration: 180 });
    savedScale.value = zoomScale;
    if (zoomScale <= 1) {
      translateX.value = withSpring(0, SPRING_CONFIG);
      translateY.value = withSpring(0, SPRING_CONFIG);
      savedTranslateX.value = 0;
      savedTranslateY.value = 0;
    } else if (fittedWidth > 0 && fittedHeight > 0) {
      const boundX = Math.max(0, (fittedWidth * zoomScale - containerSize.width) / 2 + 24);
      const boundY = Math.max(0, (fittedHeight * zoomScale - containerSize.height) / 2 + 24);
      const clampedX = Math.max(-boundX, Math.min(boundX, savedTranslateX.value));
      const clampedY = Math.max(-boundY, Math.min(boundY, savedTranslateY.value));
      translateX.value = withTiming(clampedX, { duration: 180 });
      translateY.value = withTiming(clampedY, { duration: 180 });
      savedTranslateX.value = clampedX;
      savedTranslateY.value = clampedY;
    }
  }, [
    zoomScale,
    fittedWidth,
    fittedHeight,
    containerSize.width,
    containerSize.height,
    scale,
    savedScale,
    translateX,
    translateY,
    savedTranslateX,
    savedTranslateY,
  ]);

  useEffect(() => {
    if (lastHandledFocusRef.current === focusSequence) {
      return;
    }
    if (!loaded || !zone || naturalSize.width === 0 || fittedWidth === 0 || fittedHeight === 0) {
      return;
    }
    lastHandledFocusRef.current = focusSequence;

    const targetScale = scale.value < 1.5 ? 1.8 : scale.value;
    const maxPanX = Math.max(0, (fittedWidth * targetScale - containerSize.width) / 2 + 24);
    const maxPanY = Math.max(0, (fittedHeight * targetScale - containerSize.height) / 2 + 24);

    const rawX = (0.5 - (zone.x + zone.width / 2)) * fittedWidth * targetScale;
    const rawY = (0.5 - (zone.y + zone.height / 2)) * fittedHeight * targetScale;
    const clampedX = Math.max(-maxPanX, Math.min(maxPanX, rawX));
    const clampedY = Math.max(-maxPanY, Math.min(maxPanY, rawY));

    scale.value = withSpring(targetScale, SPRING_CONFIG);
    savedScale.value = targetScale;
    translateX.value = withSpring(clampedX, SPRING_CONFIG);
    translateY.value = withSpring(clampedY, SPRING_CONFIG);
    savedTranslateX.value = clampedX;
    savedTranslateY.value = clampedY;
    onZoomChange(targetScale);
  }, [
    focusSequence,
    loaded,
    naturalSize.width,
    zone,
    fittedWidth,
    fittedHeight,
    containerSize.width,
    containerSize.height,
    scale,
    savedScale,
    translateX,
    translateY,
    savedTranslateX,
    savedTranslateY,
    onZoomChange,
  ]);

  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setContainerSize({ width, height });
  };

  const maxPanX = Math.max(40, (fittedWidth * 3) / 2);
  const maxPanY = Math.max(40, (fittedHeight * 3) / 2);

  const pinchGesture = Gesture.Pinch()
    .onUpdate((e) => {
      const next = Math.min(3, Math.max(0.75, savedScale.value * e.scale));
      scale.value = next;
    })
    .onEnd(() => {
      if (scale.value < 1) {
        scale.value = withSpring(1, SPRING_CONFIG);
        savedScale.value = 1;
        translateX.value = withSpring(0, SPRING_CONFIG);
        translateY.value = withSpring(0, SPRING_CONFIG);
        savedTranslateX.value = 0;
        savedTranslateY.value = 0;
        runOnJS(onZoomChange)(1);
      } else {
        savedScale.value = scale.value;
        runOnJS(onZoomChange)(scale.value);
      }
    });

  const panGesture = Gesture.Pan()
    .onUpdate((e) => {
      if (scale.value <= 1) return;
      translateX.value = Math.max(-maxPanX, Math.min(maxPanX, savedTranslateX.value + e.translationX));
      translateY.value = Math.max(-maxPanY, Math.min(maxPanY, savedTranslateY.value + e.translationY));
    })
    .onEnd(() => {
      savedTranslateX.value = translateX.value;
      savedTranslateY.value = translateY.value;
    });

  const doubleTapGesture = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd(() => {
      if (scale.value > 1.1) {
        scale.value = withSpring(1, SPRING_CONFIG);
        savedScale.value = 1;
        translateX.value = withSpring(0, SPRING_CONFIG);
        translateY.value = withSpring(0, SPRING_CONFIG);
        savedTranslateX.value = 0;
        savedTranslateY.value = 0;
        runOnJS(onZoomChange)(1);
      } else {
        scale.value = withSpring(2, SPRING_CONFIG);
        savedScale.value = 2;
        runOnJS(onZoomChange)(2);
      }
    });

  const composedGesture = Gesture.Simultaneous(
    doubleTapGesture,
    Gesture.Simultaneous(pinchGesture, panGesture),
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }));

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View
        onLayout={onLayout}
        className="flex-1 items-center justify-center overflow-hidden bg-muted/40"
      >
        {!loaded && (
          <View className="absolute inset-0 items-center justify-center z-10">
            <ActivityIndicator size="large" />
          </View>
        )}
        <GestureDetector gesture={composedGesture}>
          <Animated.View style={[{ alignItems: "center", justifyContent: "center" }, animatedStyle]}>
            <View
              style={{
                width: fittedWidth || undefined,
                height: fittedHeight || undefined,
              }}
              className="rounded-[4px] bg-white shadow-card overflow-hidden"
            >
              <Image
                source={headers ? { uri, headers } : { uri }}
                style={{
                  width: fittedWidth || "100%",
                  height: fittedHeight || "100%",
                }}
                contentFit={
                  naturalSize.width > 0 && naturalSize.height > 0 ? "fill" : "contain"
                }
                onLoad={(event) => {
                  setLoaded(true);
                  if (event.source.width > 0 && event.source.height > 0) {
                    setNaturalSize({
                      width: event.source.width,
                      height: event.source.height,
                    });
                  }
                }}
                onError={(event) => onRenderError(viewerFailure("render", event.error))}
              />
              {zone && fittedWidth > 0 && fittedHeight > 0 && (
                <ZoneHighlightOverlay
                  zone={zone}
                  marker={marker}
                  focusSequence={focusSequence}
                />
              )}
            </View>
          </Animated.View>
        </GestureDetector>
      </View>
    </GestureHandlerRootView>
  );
}
