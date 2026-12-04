import { router } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { AllowanceGrid, dayState } from '@/components/allowance-grid';
import { Button } from '@/components/button';
import { Field } from '@/components/field';
import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useTheme } from '@/hooks/use-theme';
import { Tap } from '@/motion/tap';
import { api, describeError } from '@/services/api';
import { currentPeriod, formatDate, formatMoney, formatMonth, pluralise, shiftPeriod } from '@/services/format';
import type { AllowanceMonth } from '@/services/types';

/**
 * A month of someone's daily allowance and the means to move between months.
 * With no user id it is the signed-in person's own month; with one it is that
 * person's, for an administrator.
 */
export function useAllowanceMonth(userId: string | null) {
  const [period, setPeriod] = useState(currentPeriod());
  const path = userId ? `/api/v1/admin/users/${userId}/allowance?period=${period}` : `/api/v1/allowance/?period=${period}`;
  const request = useRequest(() => api<AllowanceMonth>(path), [path]);
  return { userId, period, setPeriod, ...request };
}

type Props = {
  month: ReturnType<typeof useAllowanceMonth>;
  /** Whose month it is, for the wording: "you" on one's own, a first name otherwise. */
  firstName?: string;
  currency?: string;
};

/**
 * The daily allowance as a calendar with the day that is picked spelled out
 * under it. On their own month a person asks for a day to be paid as offsite,
 * saying where they went; it stays at the home amount until their approvers
 * approve it. An administrator sets a day to offsite or back directly, and
 * un-approves a day or approves it again.
 */
export function AllowanceCalendar({ month, firstName, currency }: Props) {
  const theme = useTheme();
  const { userId, period, setPeriod, data, error, setData } = month;
  const own = userId === null;
  const [selected, setSelected] = useState<string | null>(null);
  const [where, setWhere] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // While the next month loads, the grid keeps showing the month it has.
  const shown = data?.period ?? period;
  const isCurrent = period >= currentPeriod();
  const money = (n: number) => formatMoney(n, currency);

  const move = (by: number) => {
    setPeriod(shiftPeriod(period, by));
    setSelected(null);
    setProblem(null);
  };

  /** Every change answers with the month as it now stands. */
  const act = async (key: string, path: string, body: object) => {
    setBusy(key);
    setProblem(null);
    try {
      const next = await api<AllowanceMonth | unknown>(path, { method: 'POST', body });
      if (next && typeof next === 'object' && 'days' in next) setData(next as AllowanceMonth);
      else month.reload();
      setWhere('');
    } catch (err) {
      setProblem(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const entry = selected ? data?.days.find((d) => d.day === selected) : undefined;
  const state = dayState(entry);
  const offsiteRate = data?.daily_allowance_offsite ?? null;
  const inReach = !!data && !!selected && selected <= data.today && selected >= data.earliest;
  const who = own ? 'You' : (firstName ?? 'They');

  // What the picked day is, in a line or two.
  const lines: string[] = [];
  if (selected && data) {
    if (state === 'none') lines.push('No allowance for this day.');
    if (state === 'home') lines.push(`Paid at the home amount, ${money(entry!.amount)}.`);
    if (state === 'offsite') lines.push(`Paid as an offsite day, ${money(entry!.amount)}${entry!.offsite_note ? `: ${entry!.offsite_note}` : ''}.`);
    if (state === 'cleared') lines.push(`Cleared when the month was closed, ${money(entry!.amount)}${entry!.place === 'offsite' ? ' as an offsite day' : ''}.`);
    if (state === 'off') lines.push(entry!.amount_home == null ? 'Not paid: the ask for an offsite day was not approved.' : 'Un-approved, so not paid.');
    if (state === 'asked') {
      const stage = entry!.waiting_on_name ? `with ${entry!.waiting_on_name}${entry!.levels > 1 ? `, level ${entry!.waiting_level} of ${entry!.levels}` : ''}` : 'with the super admin';
      lines.push(
        `${who} asked for this to be an offsite day (${money(entry!.offsite_amount ?? 0)})${entry!.offsite_note ? `: ${entry!.offsite_note}` : ''}. It is ${stage}${
          entry!.amount_home == null ? ', and not paid until then.' : `; until then it stays at ${money(entry!.amount)}.`
        }`,
      );
    }
    if (entry?.offsite_status === 'rejected' && entry.offsite_reply) lines.push(`Offsite was not approved: ${entry.offsite_reply}`);
  }

  // The person may ask for any reachable day that is not already offsite, asked, cleared or un-approved.
  const canAsk = own && !!data?.can_ask && inReach && (state === 'none' || state === 'home' || (state === 'off' && entry?.amount_home == null));
  const rule = !own && !!data?.can_rule;
  const adminPath = `/api/v1/admin/users/${userId}/allowance/day`;

  return (
    <View style={styles.box}>
      <View style={styles.nav}>
        <Tap accessibilityRole="button" accessibilityLabel="Previous month" scale={0.88} hitSlop={8} onPress={() => move(-1)} style={styles.arrow}>
          <SymbolView name={{ ios: 'chevron.left', android: 'chevron_left', web: 'chevron_left' }} size={18} tintColor={theme.textSecondary} />
        </Tap>
        <ThemedText type="smallSemi" style={styles.month}>
          {formatMonth(period)}
        </ThemedText>
        <Tap accessibilityRole="button" accessibilityLabel="Next month" disabled={isCurrent} scale={0.88} hitSlop={8} onPress={() => move(1)} style={[styles.arrow, { opacity: isCurrent ? 0.3 : 1 }]}>
          <SymbolView name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }} size={18} tintColor={theme.textSecondary} />
        </Tap>
      </View>
      <AllowanceGrid
        period={shown}
        days={data?.days ?? []}
        today={data?.today}
        selected={selected}
        onPressDay={(day) => {
          setSelected(day === selected ? null : day);
          setProblem(null);
        }}
      />
      <ThemedText type="small" themeColor="textSecondary">
        {data
          ? data.days.length === 0
            ? `Nothing on the sheet for ${formatMonth(shown)}.`
            : `${pluralise(data.paid_days, 'day')} paid, ${money(data.paid_total)}${data.offsite_days ? `, ${data.offsite_days} of them offsite` : ''}.`
          : (error ?? 'Loading the days…')}
        {data && !selected ? (own ? (data.can_ask ? ' Tap a day you were offsite to ask for the offsite amount.' : '') : data.can_rule ? ' Tap a day to change it.' : '') : ''}
      </ThemedText>

      {selected && data ? (
        <View style={[styles.panel, { backgroundColor: theme.surface, borderColor: theme.border }]}>
          <ThemedText type="smallSemi">{formatDate(selected)}</ThemedText>
          {lines.map((line) => (
            <ThemedText key={line} type="small" themeColor="textSecondary">
              {line}
            </ThemedText>
          ))}

          {canAsk && offsiteRate ? (
            <>
              <Field label="Where did you go?" value={where} onChangeText={setWhere} placeholder="Client visit in Pune, for example" maxLength={300} />
              <View style={styles.actions}>
                <Button
                  title={`Ask for the offsite amount, ${money(offsiteRate)}`}
                  compact
                  loading={busy === 'ask'}
                  disabled={busy !== null || !where.trim()}
                  onPress={() => act('ask', '/api/v1/allowance/offsite', { day: selected, note: where.trim() })}
                />
              </View>
            </>
          ) : null}
          {own && state === 'asked' ? (
            <View style={styles.actions}>
              <Button title="Take the ask back" variant="secondary" compact loading={busy === 'cancel'} disabled={busy !== null} onPress={() => act('cancel', '/api/v1/allowance/offsite/cancel', { day: selected })} />
            </View>
          ) : null}

          {rule && state !== 'cleared' ? (
            <View style={styles.actions}>
              {/* To offsite: a home day, a day asked for, a refused ask, or a reachable day with no allowance. */}
              {offsiteRate && (state === 'home' || state === 'asked' || (state === 'off' && entry?.amount_home == null) || (state === 'none' && inReach)) ? (
                <Button
                  title={state === 'none' ? `Add as an offsite day, ${money(offsiteRate)}` : `Make it offsite, ${money(offsiteRate)}`}
                  compact
                  loading={busy === 'offsite'}
                  disabled={busy !== null}
                  onPress={() => act('offsite', adminPath, { day: selected, place: 'offsite' })}
                />
              ) : null}
              {state === 'offsite' || state === 'asked' ? (
                <Button
                  title={entry?.amount_home == null ? 'Remove the day' : state === 'asked' ? 'Keep it at home' : 'Back to the home amount'}
                  variant="secondary"
                  compact
                  loading={busy === 'home'}
                  disabled={busy !== null}
                  onPress={() => act('home', adminPath, { day: selected, place: 'home' })}
                />
              ) : null}
              {entry && entry.status === 'approved' ? (
                <Button title="Un-approve" variant="secondary" compact loading={busy === 'unapprove'} disabled={busy !== null} onPress={() => act('unapprove', `/api/v1/claims/${entry.claim_id}/unapprove`, {})} />
              ) : null}
              {entry && entry.status === 'rejected' && entry.amount_home != null ? (
                <Button title="Approve again" compact loading={busy === 'reapprove'} disabled={busy !== null} onPress={() => act('reapprove', `/api/v1/claims/${entry.claim_id}/reapprove`, {})} />
              ) : null}
            </View>
          ) : null}

          {entry ? (
            <Tap accessibilityRole="link" hitSlop={6} scale={0.97} onPress={() => router.push({ pathname: '/claim/[id]', params: { id: entry.claim_id } })} style={styles.open}>
              <ThemedText type="caption" style={{ color: theme.accentStrong, fontWeight: 600 }}>
                Open this day’s entry
              </ThemedText>
            </Tap>
          ) : null}
          {problem ? (
            <ThemedText type="small" style={{ color: theme.danger }}>
              {problem}
            </ThemedText>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: Spacing.two },
  nav: { flexDirection: 'row', alignItems: 'center' },
  arrow: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  month: { flex: 1, textAlign: 'center' },
  panel: { gap: Spacing.two, padding: Spacing.three, borderRadius: Radius.medium, borderWidth: 1 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  open: { alignSelf: 'flex-start', paddingVertical: Spacing.half },
});
