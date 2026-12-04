import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { Tap } from '@/motion/tap';
import type { ClaimStatus } from '@/services/types';

export type AllowanceDay = { day: string; claim_id: string; status: ClaimStatus; amount: number };

type Props = {
  /** The month shown, YYYY-MM. */
  period: string;
  /** The days that have an allowance entry. */
  days: AllowanceDay[];
  /** Today, YYYY-MM-DD, to ring it. */
  today?: string;
  /** Called for a day that has an entry; without it the days are not pressable. */
  onPressDay?: (day: AllowanceDay) => void;
  /** A day being changed right now. */
  busyDay?: string | null;
};

const WEEK = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

/**
 * A month of daily allowance as a calendar, Monday first. A filled day was
 * paid, a struck-through one was un-approved, a green one is already cleared,
 * and a bare number has no entry: not due, not yet, or a Sunday that is not paid.
 */
export function AllowanceGrid({ period, days, today, onPressDay, busyDay }: Props) {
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
            const off = entry?.status === 'rejected';
            const cleared = entry?.status === 'cleared';
            const ink = !entry ? theme.textMuted : off ? theme.danger : '#FFFFFF';
            const ground = !entry ? 'transparent' : off ? theme.dangerSoft : cleared ? theme.success : theme.accent;
            const words = !entry ? 'no allowance' : off ? 'un-approved' : cleared ? 'cleared' : 'paid';
            const pressable = !!entry && !!onPressDay && !cleared;
            return (
              <Tap
                key={i}
                accessibilityRole={pressable ? 'button' : undefined}
                accessibilityLabel={`${n}, ${words}`}
                disabled={!pressable || busyDay === iso}
                scale={0.9}
                onPress={() => entry && onPressDay?.(entry)}
                outerStyle={styles.cell}
                style={[styles.day, { backgroundColor: ground, borderColor: iso === today ? theme.text : 'transparent', opacity: busyDay === iso ? 0.4 : 1 }]}>
                <ThemedText type="small" style={[styles.number, { color: ink, textDecorationLine: off ? 'line-through' : 'none' }]}>
                  {n}
                </ThemedText>
              </Tap>
            );
          })}
        </View>
      ))}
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
});
