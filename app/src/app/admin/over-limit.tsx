import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Chip } from '@/components/chip';
import { ClaimRow } from '@/components/claim-row';
import { GroupCard } from '@/components/group-card';
import { EmptyNote, ErrorNote, Screen } from '@/components/screen';
import { ClaimsSkeleton } from '@/components/skeleton';
import { STATUS_ICON } from '@/constants/status';
import { Spacing, type ToneName } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useSession } from '@/hooks/use-session';
import { api } from '@/services/api';
import { formatMoney, pluralise } from '@/services/format';
import type { OverLimitPage } from '@/services/types';

type State = 'waiting' | 'allowed' | 'rejected';

const STATES: { value: State; label: string; tone: ToneName; title: string; empty: string }[] = [
  { value: 'waiting', label: 'Waiting', tone: 'amber', title: 'Waiting to be allowed or rejected', empty: 'Nothing above a limit is waiting. A claim filed above one shows here the moment it is submitted.' },
  { value: 'allowed', label: 'Allowed', tone: 'green', title: 'Allowed as exceptions', empty: 'No exceptions allowed yet.' },
  { value: 'rejected', label: 'Rejected', tone: 'pink', title: 'Rejected', empty: 'No claim above a limit has been rejected.' },
];

/** The super admin's list of claims filed above a spending limit: those waiting on them, those allowed as exceptions, and those rejected. */
export default function OverLimitScreen() {
  const { company } = useSession();
  const [state, setState] = useState<State>('waiting');
  const { data, error, loading, reload } = useRequest(() => api<OverLimitPage>(`/api/v1/approvals/over-limit?state=${state}`), [state]);
  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  const currency = company?.currency;
  const current = STATES.find((s) => s.value === state) ?? STATES[0];
  const items = data?.items ?? [];
  const total = formatMoney(data?.total_amount ?? 0, currency);
  const withApprovers = (data?.waiting ?? 0) - (data?.ready ?? 0);
  const subtitle =
    items.length === 0
      ? undefined
      : state !== 'waiting'
        ? `${total} in total`
        : withApprovers === 0
          ? `${total} in total, all waiting for you`
          : `${total} in total. ${data?.ready ?? 0} waiting for you, ${withApprovers} still with ${withApprovers === 1 ? 'its' : 'their'} approvers`;

  return (
    <Screen
      scroll
      title="Above the limit"
      subtitle="Claims filed above a spending limit. Each goes through its approvers as usual and then waits for you: open it to allow it as an exception, with a reason, or reject it. The person who filed it is not told it is above the limit."
      back>
      <>
        <View style={styles.chips}>
          {STATES.map((s) => (
            <Chip key={s.value} label={data ? `${s.label} · ${data[s.value]}` : s.label} tone={s.tone} icon={s.value === 'waiting' ? STATUS_ICON.submitted : s.value === 'allowed' ? STATUS_ICON.approved : STATUS_ICON.rejected} selected={state === s.value} onPress={() => setState(s.value)} />
          ))}
        </View>
        {error ? <ErrorNote message={error} onRetry={reload} /> : null}
        {loading && !data ? <ClaimsSkeleton rows={2} /> : null}
        {data ? (
          <View style={styles.group}>
            <GroupCard
              tone={current.tone}
              icon={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
              kicker={pluralise(items.length, 'claim')}
              title={current.title}
              subtitle={subtitle}>
              {items.length === 0 ? <EmptyNote>{current.empty}</EmptyNote> : null}
              {items.map((c, i) => (
                <ClaimRow key={c.id} claim={c} index={i} showEmployee showStatus={state !== 'waiting'} last={i === items.length - 1} />
              ))}
            </GroupCard>
          </View>
        ) : null}
      </>
    </Screen>
  );
}

const styles = StyleSheet.create({
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.one, paddingBottom: Spacing.three },
  group: { paddingTop: Spacing.one },
});
