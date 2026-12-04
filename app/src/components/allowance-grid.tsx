import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing, Tones } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { Tap } from '@/motion/tap';
import type { AllowanceDay } from '@/services/types';

type Props = {
  /** The month shown, YYYY-MM. */
  period: string;
  /** The days that have an allowance entry. */
  days: AllowanceDay[];
  /** Today, YYYY-MM-DD: days after it cannot be picked. */
  today?: string;
  /** The day picked, YYYY-MM-DD. */
  selected?: string | null;
  /** Called with the day pressed, and its entry if it has one. */
  onPressDay?: (day: string, entry: AllowanceDay | undefined) => void;
};

const WEEK = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

/** How one day reads: paid at home, paid as offsite, asked to be offsite, taken off, or nothing. */
export function dayState(entry: AllowanceDay | undefined): 'none' | 'home' | 'offsite' | 'asked' | 'off' | 'cleared' {
  if (!entry) return 'none';
  if (entry.status === 'cleared') return 'cleared';
  if (entry.offsite_status === 'requested') return 'asked';
  if (entry.status === 'rejected') return 'off';
  return entry.place === 'offsite' ? 'offsite' : 'home';
}

/**
 * A month of daily allowance as a calendar, Monday first. A sage day was paid
 * at the home amount and a blue one as offsite; an amber dot marks a day asked
 * to be offsite and still with an approver; a struck-through day is not paid;
 * a green one is already cleared; a bare number has no allowance.
 */
export function AllowanceGrid({ period, days, today, selected, onPressDay }: Props) {
  const theme = useTheme();
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const count = new Date(year, month, 0).getDate();
  // Blank cells before the 1st, so it falls under its weekday.
  const lead = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const byDay = new Map(days.map((d) => [d.day, d]));
  const cells: (number | null)[] = [...Array.from({ length: lead }, () => null), ...Array.from({ length: count }, (_, i) => i + 1)];
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks = Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7));

  return (
    <View style={styles.grid}>
      <View style={styles.week}>
        {WEEK.map((w, i) => (
          <ThemedText key={i} type="caption" themeColor="textMuted" style={styles.head}>
            {w}
          </ThemedText>
        ))}
      </View>
      {weeks.map((week, w) => (
        <View key={w} style={styles.week}>
          {week.map((n, i) => {
            if (n === null) return <View key={i} style={styles.cell} />;
            const iso = `${period}-${String(n).padStart(2, '0')}`;
            const entry = byDay.get(iso);
            const state = dayState(entry);
            // A day asked to be offsite keeps the colour of what it is paid at now: sage if it has a home amount, plain if it has none yet.
            const waitingBare = state === 'asked' && entry?.amount_home == null;
            const ground =
              state === 'none' || waitingBare ? 'transparent' : state === 'off' ? theme.dangerSoft : state === 'cleared' ? theme.success : state === 'offsite' ? Tones.blue.base : theme.accent;
            const ink = state === 'none' ? theme.textMuted : waitingBare ? theme.warning : state === 'off' ? theme.danger : '#FFFFFF';
            const words = { none: 'no allowance', home: 'paid at the home amount', offsite: 'paid as offsite', asked: 'asked to be offsite', off: 'not paid', cleared: 'cleared' }[state];
            const pressable = !!onPressDay && (!today || iso <= today);
            const picked = selected === iso;
            return (
              <Tap
                key={i}
                accessibilityRole={pressable ? 'button' : undefined}
                accessibilityLabel={`${n}, ${words}`}
                accessibilityState={{ selected: picked }}
                disabled={!pressable}
                scale={0.9}
                onPress={() => onPressDay?.(iso, entry)}
                outerStyle={styles.cell}
                style={[styles.day, { backgroundColor: ground, borderColor: picked ? theme.text : iso === today ? theme.textMuted : 'transparent', opacity: pressable || state !== 'none' ? 1 : 0.5 }]}>
                <ThemedText type="small" style={[styles.number, { color: ink, textDecorationLine: state === 'off' ? 'line-through' : 'none' }]}>
                  {n}
                </ThemedText>
                {state === 'asked' ? <View style={[styles.dot, { backgroundColor: theme.warning, borderColor: theme.surface }]} /> : null}
              </Tap>
            );
          })}
        </View>
      ))}
      <View style={styles.legend}>
        {(
          [
            ['Home', theme.accent],
            ['Offsite', Tones.blue.base],
            ['Asked', theme.warning],
            ['Not paid', theme.dangerSoft],
          ] as const
        ).map(([label, color]) => (
          <View key={label} style={styles.key}>
            <View style={[label === 'Asked' ? styles.keyDot : styles.swatch, { backgroundColor: color }]} />
            <ThemedText type="caption" themeColor="textSecondary">
              {label}
            </ThemedText>
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { gap: Spacing.one },
  week: { flexDirection: 'row', gap: Spacing.one },
  head: { flex: 1, textAlign: 'center', fontWeight: 600 },
  cell: { flex: 1, height: 38 },
  // The press wrapper takes the column; the day fills it.
  day: { height: 38, borderRadius: 10, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  number: { fontWeight: 600, fontVariant: ['tabular-nums'] },
  dot: { position: 'absolute', top: 3, right: 3, width: 9, height: 9, borderRadius: 5, borderWidth: 1.5 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.three, paddingTop: Spacing.one },
  key: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one },
  swatch: { width: 12, height: 12, borderRadius: 4 },
  keyDot: { width: 9, height: 9, borderRadius: 5 },
});
