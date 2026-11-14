import { useEffect, useRef, type ComponentRef, type ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

import { dom, gsap, reducedMotion } from '@/motion/web';

export type FloatProps = {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  dx?: number;
  dy?: number;
  rotate?: number;
  duration?: number;
  delay?: number;
};

/** Something adrift: it fades in, then sways on a slow GSAP loop. Still, but present, under reduced motion. */
export function Float({ children, style, dx = 0, dy = 12, rotate = 4, duration = 7, delay = 0 }: FloatProps) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  useEffect(() => {
    const el = dom(ref);
    if (!el || reducedMotion()) return;
    const tl = gsap.timeline();
    tl.from(el, { autoAlpha: 0, scale: 0.9, duration: 0.9, delay, ease: 'power2.out' });
    const sway = gsap.fromTo(el, { x: -dx, y: -dy, rotation: -rotate }, { x: dx, y: dy, rotation: rotate, duration, delay, ease: 'sine.inOut', repeat: -1, yoyo: true });
    return () => {
      tl.kill();
      sway.kill();
      gsap.set(el, { clearProps: 'transform,opacity,visibility' });
    };
  }, [dx, dy, rotate, duration, delay]);
  return (
    <View ref={ref} style={style}>
      {children}
    </View>
  );
}
