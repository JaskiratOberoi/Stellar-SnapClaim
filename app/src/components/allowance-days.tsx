import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { AllowanceGrid, type AllowanceDay } from '@/components/allowance-grid';
import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useTheme } from '@/hooks/use-theme';
import { Tap } from '@/motion/tap';
import { api, describeError } from '@/services/api';
import { currentPeriod, formatMoney, formatMonth, pluralise, shiftPeriod } from '@/services/format';
import type { AllowanceMonth } from '@/services/types';

/**
 * One person's daily allowance, month by month, for an administrator: tap a
 * paid day to un-approve it (a day of leave, say), and tap it again to approve
 * it. A cleared day was settled when its month was closed and stays as it is.
 */
export function AllowanceDays({ userId, firstName, currency }: { userId: string; firstName: string; currency?: string }) {
  const theme = useTheme();
  const [period, setPeriod] = useState(currentPeriod());
  const { data, error, reload } = useRequest(() => api<AllowanceMonth>(`/api/v1/admin/users/${userId}/allowance?period=${period}`), [userId, period]);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // While the next month loads, the grid keeps showing the month it has.
  const shown = data?.period ?? period;
  const isCurrent = period >= currentPeriod();

  const toggle = async (d: AllowanceDay) => {
    setBusy(d.day);
    setProblem(null);
    try {
      await api(`/api/v1/claims/${d.claim_id}/${d.status === 'rejected' ? 'reapprove' : 'unapprove'}`, { method: 'POST', body: {} });
      reload();
    } catch (err) {
      setProblem(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const off = data ? data.days.filter((d) => d.status === 'rejected').length : 0;
  return (
    <View style={[styles.box, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.nav}>
        <Tap accessibilityRole="button" accessibilityLabel="Previous month" scale={0.88} hitSlop={8} onPress={() => setPeriod(shiftPeriod(period, -1))} style={styles.arrow}>
          <SymbolView name={{ ios: 'chevron.left', android: 'chevron_left', web: 'chevron_left' }} size={18} tintColor={theme.textSecondary} />
        </Tap>
        <ThemedText type="smallSemi" style={styles.month}>
          {formatMonth(period)}
        </ThemedText>
        <Tap accessibilityRole="button" accessibilityLabel="Next month" disabled={isCurrent} scale={0.88} hitSlop={8} onPress={() => setPeriod(shiftPeriod(period, 1))} style={[styles.arrow, { opacity: isCurrent ? 0.3 : 1 }]}>
          <SymbolView name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }} size={18} tintColor={theme.textSecondary} />
        </Tap>
      </View>
      <AllowanceGrid period={shown} days={data?.days ?? []} today={data?.today} onPressDay={data?.can_rule ? toggle : undefined} busyDay={busy} />
      <ThemedText type="small" themeColor="textSecondary">
        {data
          ? data.days.length === 0
            ? `Nothing on ${firstName}'s sheet for ${formatMonth(shown)}.`
            : `${pluralise(data.paid_days, 'day')} paid, ${formatMoney(data.paid_total, currency)}${off ? `; ${pluralise(off, 'day')} un-approved` : ''}.${data.can_rule ? ' Tap a day to un-approve it, and again to approve it.' : ''}`
          : (error ?? 'Loading the days…')}
      </ThemedText>
      {problem ? (
        <ThemedText type="small" style={{ color: theme.danger }}>
          {problem}
        </ThemedText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: Spacing.two, padding: Spacing.three, borderRadius: Radius.medium },
  nav: { flexDirection: 'row', alignItems: 'center' },
  arrow: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  month: { flex: 1, textAlign: 'center' },
});
