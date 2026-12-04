import { useRef, useState, type PointerEvent } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { Radius } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

type Props = {
  uri: string;
  /** A fixed height; without one it fills the space it is given. */
  height?: number;
  style?: StyleProp<ViewStyle>;
};

const CLOSE = 2.6;
const CLOSER = 4.5;
const clamp = (n: number) => Math.min(100, Math.max(0, n));

/**
 * A receipt that can be read without opening it. With a mouse, moving over it
 * magnifies the print under the pointer, and a click goes closer still. With a
 * finger, a tap zooms in where it lands, a drag moves around, and another tap
 * zooms back out. The picture is scaled about the point being looked at, so
 * that point stays put under the pointer or finger.
 */
export function ReceiptZoom({ uri, height, style }: Props) {
  const theme = useTheme();
  const [zoom, setZoom] = useState(1);
  // The point the picture is scaled about, as a share of the box.
  const [at, setAt] = useState({ x: 50, y: 50 });
  // A finger on the picture: where it was last, and whether it has moved enough to be a drag rather than a tap.
  const finger = useRef<{ x: number; y: number; moved: boolean } | null>(null);

  const spot = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return { x: clamp(((e.clientX - box.left) / box.width) * 100), y: clamp(((e.clientY - box.top) / box.height) * 100) };
  };

  const onEnter = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    setAt(spot(e));
    setZoom((z) => (z === 1 ? CLOSE : z));
  };

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse') {
      setAt(spot(e));
      return;
    }
    const f = finger.current;
    if (!f) return;
    const dx = e.clientX - f.x;
    const dy = e.clientY - f.y;
    if (!f.moved && Math.hypot(dx, dy) < 8) return;
    f.moved = true;
    f.x = e.clientX;
    f.y = e.clientY;
    if (zoom === 1) return;
    // Dragging the picture by d moves the point it is scaled about the other way, by d over (zoom - 1).
    const box = e.currentTarget.getBoundingClientRect();
    setAt((p) => ({ x: clamp(p.x - ((dx / box.width) * 100) / (zoom - 1)), y: clamp(p.y - ((dy / box.height) * 100) / (zoom - 1)) }));
  };

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse') return;
    finger.current = { x: e.clientX, y: e.clientY, moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse') {
      // A click goes closer, and the next one back.
      setZoom((z) => (z >= CLOSER ? CLOSE : CLOSER));
      return;
    }
    const f = finger.current;
    finger.current = null;
    if (!f || f.moved) return;
    // A tap: in where it landed, or back out.
    if (zoom === 1) {
      setAt(spot(e));
      setZoom(CLOSE);
    } else setZoom(1);
  };

  const onLeave = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse') setZoom(1);
  };

  return (
    <View style={[styles.frame, height ? { height } : styles.fill, { backgroundColor: theme.backgroundElement }, style]}>
      <div
        role="img"
        aria-label="Receipt. Move the pointer over it, or tap it, to zoom in."
        onPointerEnter={onEnter}
        onPointerMove={onMove}
        onPointerDown={onDown}
        onPointerUp={onUp}
        onPointerLeave={onLeave}
        onPointerCancel={() => {
          finger.current = null;
        }}
        style={{
          position: 'absolute',
          inset: 0,
          overflow: 'hidden',
          cursor: zoom >= CLOSER ? 'zoom-out' : 'zoom-in',
          // Zoomed in, a drag moves the picture; fitted, it scrolls the page as usual.
          touchAction: zoom === 1 ? 'pan-y' : 'none',
          userSelect: 'none',
          WebkitUserSelect: 'none',
        }}>
        <img
          src={uri}
          alt=""
          draggable={false}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            transform: `scale(${zoom})`,
            transformOrigin: `${at.x}% ${at.y}%`,
            transition: 'transform 160ms cubic-bezier(0.16, 1, 0.3, 1)',
            pointerEvents: 'none',
          }}
        />
      </div>
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { borderRadius: Radius.medium, overflow: 'hidden' },
  fill: { flex: 1, minHeight: 240 },
});
