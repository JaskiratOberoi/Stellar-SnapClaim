import { StyleSheet, useWindowDimensions, View, type DimensionValue } from 'react-native';
import Svg, { Circle, Line, Path, Rect } from 'react-native-svg';

import { Palette, Tones, type ToneName } from '@/constants/theme';
import { Float } from '@/motion/float';

/** A receipt slip, small: paper, a few lines, the total picked out. */
function Slip({ width }: { width: number }) {
  let bottom = '';
  for (let x = 56; x > 4; x -= 8) bottom += ` L${x - 4} 77 L${x - 8} 72`;
  return (
    <Svg width={width} height={(width * 80) / 60} viewBox="0 0 60 80" fill="none">
      <Path d={`M4 4 H56 V72${bottom} Z`} fill={Palette.surface} stroke={Palette.border} strokeWidth={1.5} strokeLinejoin="round" />
      <Rect x={12} y={14} width={22} height={5} rx={2.5} fill={Palette.text} opacity={0.45} />
      <Rect x={12} y={26} width={34} height={4} rx={2} fill="#D4CFC5" />
      <Rect x={12} y={35} width={26} height={4} rx={2} fill="#D4CFC5" />
      <Line x1={12} y1={47} x2={48} y2={47} stroke={Palette.border} strokeWidth={1.5} strokeDasharray="3 3" />
      <Rect x={12} y={55} width={14} height={5} rx={2.5} fill={Palette.text} opacity={0.45} />
      <Rect x={32} y={55} width={16} height={5} rx={2.5} fill={Tones.green.base} />
    </Svg>
  );
}

/** A stage seal in its tone, ticked. */
function Seal({ size, tone }: { size: number; tone: ToneName }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 40 40" fill="none">
      <Circle cx={20} cy={20} r={18} fill={Tones[tone].soft} />
      <Circle cx={20} cy={20} r={12} fill={Tones[tone].base} />
      <Path d="M14.5 20.5 L18.5 24.5 L26 16" stroke="#FFFFFF" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

type Item = {
  kind: 'slip' | 'seal';
  size: number;
  tone?: ToneName;
  left?: DimensionValue;
  right?: DimensionValue;
  top: DimensionValue;
  tilt: number;
  dx: number;
  dy: number;
  rotate: number;
  duration: number;
  delay: number;
  /** Sits beside the form, so it only shows where the window is wider than the form. */
  wideOnly?: boolean;
};

// Slips drift like paper on a slow draught; the four seals are the stages a claim passes through.
const ITEMS: Item[] = [
  { kind: 'slip', size: 62, left: '7%', top: '6%', tilt: -14, dx: 6, dy: 14, rotate: 5, duration: 8, delay: 0.1 },
  { kind: 'seal', size: 40, tone: 'sage', right: '11%', top: '9%', tilt: 0, dx: 8, dy: 10, rotate: 8, duration: 6.5, delay: 0.25 },
  { kind: 'slip', size: 84, right: '5%', top: '34%', tilt: 11, dx: 8, dy: 18, rotate: 4, duration: 9.5, delay: 0.4, wideOnly: true },
  { kind: 'seal', size: 34, tone: 'amber', left: '9%', top: '40%', tilt: 0, dx: 10, dy: 12, rotate: 10, duration: 7.2, delay: 0.5, wideOnly: true },
  { kind: 'seal', size: 30, tone: 'indigo', right: '16%', top: '62%', tilt: 0, dx: 9, dy: 14, rotate: 8, duration: 8.4, delay: 0.6, wideOnly: true },
  { kind: 'slip', size: 96, left: '4%', top: '66%', tilt: 9, dx: 7, dy: 16, rotate: 4, duration: 10.5, delay: 0.3, wideOnly: true },
  { kind: 'seal', size: 36, tone: 'green', left: '14%', top: '90%', tilt: 0, dx: 10, dy: 8, rotate: 10, duration: 6.8, delay: 0.7 },
  { kind: 'slip', size: 58, right: '8%', top: '86%', tilt: -9, dx: 6, dy: 12, rotate: 5, duration: 8.8, delay: 0.55 },
];

/**
 * The sign-in screen's backdrop: two soft washes of colour, and the app's own
 * things adrift over them. It sits behind the form and takes no touches; on a
 * phone only the pieces above and below the form show, so nothing crosses the fields.
 */
export function SignInBackdrop() {
  const { width } = useWindowDimensions();
  const wide = width >= 720;
  return (
    <View style={styles.root} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Float style={[styles.wash, styles.washTop, { backgroundColor: Tones.sage.soft }]} dx={14} dy={18} rotate={0} duration={14}>
        <View />
      </Float>
      <Float style={[styles.wash, styles.washBottom, { backgroundColor: Tones.amber.soft }]} dx={16} dy={14} rotate={0} duration={17} delay={0.2}>
        <View />
      </Float>
      {ITEMS.filter((i) => wide || !i.wideOnly).map((i, n) => (
        <View key={n} style={[styles.item, { left: i.left, right: i.right, top: i.top, transform: [{ rotate: `${i.tilt}deg` }] }]}>
          <Float dx={i.dx} dy={i.dy} rotate={i.rotate} duration={i.duration} delay={i.delay}>
            {i.kind === 'slip' ? <Slip width={i.size} /> : <Seal size={i.size} tone={i.tone ?? 'sage'} />}
          </Float>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden' },
  item: { position: 'absolute' },
  wash: { position: 'absolute', borderRadius: 999, opacity: 0.7 },
  washTop: { width: 420, height: 420, top: -170, right: -150 },
  washBottom: { width: 360, height: 360, bottom: -170, left: -140 },
});
