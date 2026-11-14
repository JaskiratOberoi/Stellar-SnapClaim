import { useEffect, type ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withRepeat, withTiming } from 'react-native-reanimated';

export type FloatProps = {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** How far it wanders either side of rest, in points and degrees. */
  dx?: number;
  dy?: number;
  rotate?: number;
  /** Seconds for one sway, there and back being two. */
  duration?: number;
  delay?: number;
};

/** Something adrift: it fades in, then sways on a slow loop for as long as it is on screen. Still under Reduce Motion. */
export function Float({ children, style, dx = 0, dy = 12, rotate = 4, duration = 7, delay = 0 }: FloatProps) {
  const still = useReducedMotion();
  const t = useSharedValue(0);
  const shown = useSharedValue(0);
  useEffect(() => {
    shown.set(withDelay(delay * 1000, withTiming(1, { duration: 900 })));
    if (still) return;
    t.set(withDelay(delay * 1000, withRepeat(withTiming(1, { duration: duration * 1000, easing: Easing.inOut(Easing.sin) }), -1, true)));
  }, [t, shown, duration, delay, still]);
  const anim = useAnimatedStyle(() => {
    const k = t.value * 2 - 1;
    return { opacity: shown.value, transform: [{ translateX: k * dx }, { translateY: k * dy }, { rotate: `${k * rotate}deg` }] };
  });
  return <Animated.View style={[style, anim]}>{children}</Animated.View>;
}
