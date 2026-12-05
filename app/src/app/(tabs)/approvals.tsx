import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { InboxArt } from '@/components/art';
import { Button } from '@/components/button';
import { Chip } from '@/components/chip';
import { ClaimRow } from '@/components/claim-row';
import { Field } from '@/components/field';
import { GroupCard } from '@/components/group-card';
import { EmptyNote, ErrorNote, Screen, SectionTitle } from '@/components/screen';
import { ClaimsSkeleton } from '@/components/skeleton';
import { StatCard } from '@/components/stat-card';
import { ThemedText } from '@/components/themed-text';
import { STATUS_ICON } from '@/constants/status';
import { PhoneWidth, Radius, SidebarWidth, Spacing } from '@/constants/theme';
import { useTourOnce } from '@/guide/guide';
import { GuideTarget } from '@/guide/target';
import { approvalsTour } from '@/guide/tours';
import { useRequest } from '@/hooks/use-request';
import { useSession } from '@/hooks/use-session';
import { useTheme } from '@/hooks/use-theme';
import { Presence } from '@/motion/presence';
import { Reveal } from '@/motion/reveal';
import { api, describeError } from '@/services/api';
import { formatMoney, pluralise } from '@/services/format';
import type { ApprovalQueue, Claim } from '@/services/types';

export default function ApprovalsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const wide = width >= PhoneWidth;
  const { company, user } = useSession();
  const { data, error, loading, reload } = useRequest(() => api<ApprovalQueue>('/api/v1/approvals/'), []);
  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  useTourOnce(approvalsTour(), data !== null);

  const currency = company?.currency;
  const money = useCallback((n: number) => formatMoney(Math.round(n), currency), [currency]);
  const whole = (n: number) => String(Math.round(n));
  const all = data?.items ?? [];
  const shown = all.filter((c) => !onlyFlagged || c.policy_flags.length > 0);
  // At this person's own level (or at nobody's: a claim with no approvers waits for the super admin)...
  const yours = (c: Claim) => c.waiting_on_id == null || c.waiting_on_id === user?.id;
  const items = shown.filter(yours);
  // ...and, for the super admin only, claims waiting at someone else's level, where they may step in.
  const others = shown.filter((c) => !yours(c));
  const chosen = shown.filter((c) => selected.has(c.id));
  // What the approver is asked to approve: for a day asked to be paid as offsite, the offsite amount, not what the day is paid at now.
  const worth = (c: Claim) => (c.kind === 'allowance' && c.offsite_status === 'requested' ? (c.offsite_amount ?? c.amount) : c.amount);
  const chosenAmount = chosen.reduce((s, c) => s + worth(c), 0);
  const allTicked = items.length > 0 && items.every((c) => selected.has(c.id));
  const tickAll = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const c of items) {
        if (allTicked) next.delete(c.id);
        else next.add(c.id);
      }
      return next;
    });

  const toggle = (claim: Claim) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(claim.id)) next.delete(claim.id);
      else next.add(claim.id);
      return next;
    });

  const decide = async (decision: 'approve' | 'reject') => {
    if (chosen.length === 0) return;
    if (decision === 'reject' && !note.trim()) {
      setRejecting(true);
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const result = await api<{ decided: string[]; forwarded?: { id: string; to: string }[]; skipped: { id: string; reason: string }[] }>('/api/v1/approvals/decide', {
        body: { claim_ids: chosen.map((c) => c.id), decision, note: note.trim() || null },
      });
      // An approval at one level of several sends the claim on rather than finishing it; say where it went.
      const onward = result.forwarded ?? [];
      const next = [...new Set(onward.map((f) => f.to))].join(' and ');
      const goes = onward.length === 0 ? '' : `. ${onward.length < result.decided.length ? `${onward.length} of them go` : onward.length === 1 ? 'It goes' : 'They go'} to ${next} next`;
      // A claim above its limit, where this approval would be the last: that takes a reason, given on the claim itself.
      const needReason = result.skipped.filter((s) => s.reason === 'needs_exception').length;
      const skipped = result.skipped.length - needReason;
      const above = needReason === 0 ? '' : `. ${needReason === 1 ? '1 is' : `${needReason} are`} above the limit: open ${needReason === 1 ? 'it' : 'each'} to allow it as an exception, with a reason`;
      setNotice(`${decision === 'approve' ? 'Approved' : 'Rejected'} ${pluralise(result.decided.length, 'claim')}${skipped ? `, ${skipped} skipped` : ''}${goes}${above}`);
      setSelected(new Set());
      setNote('');
      setRejecting(false);
      reload();
      setTimeout(() => setNotice(null), needReason ? 12000 : 6000);
    } catch (err) {
      setNotice(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title="Approvals" subtitle="Claims waiting at your level. Tick what you have checked and decide in one go." scroll bottomSpace={80}>
      <>
        <View style={[styles.grid, wide && styles.gridWide]}>
          <Reveal y={10} style={styles.cell}>
            <StatCard
              tone="amber"
              icon={STATUS_ICON.submitted}
              label="Waiting for you"
              trailing={data ? money(data.total_amount) : undefined}
              value={data?.total ?? 0}
              format={whole}
              unit={`/ ${pluralise(data?.total ?? 0, 'claim')}`}
              fraction={data && data.total ? 1 : 0}
              note={data?.total ? 'Approve, or reject with a reason the employee will see' : 'Nothing waiting on you'}
            />
          </Reveal>
          <Reveal y={10} delay={60} style={styles.cell}>
            <GuideTarget id="flagged">
            <StatCard
              tone="pink"
              icon={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
              label="Flagged by policy"
              trailing={data?.flagged ? 'Worth a closer look' : 'All within policy'}
              value={data?.flagged ?? 0}
              format={whole}
              unit={`/ ${pluralise(data?.total ?? 0, 'claim')}`}
              fraction={data && data.total ? data.flagged / data.total : 0}
              note="Over a cap, late, or a possible duplicate"
              delay={60}
            />
            </GuideTarget>
          </Reveal>
        </View>

        <SectionTitle
          trailing={
            <View style={styles.chips}>
              <Chip label="All" selected={!onlyFlagged} onPress={() => setOnlyFlagged(false)} />
              <Chip label="Flagged" tone="pink" selected={onlyFlagged} onPress={() => setOnlyFlagged(true)} />
            </View>
          }>
          Queue
        </SectionTitle>
        {error ? <ErrorNote message={error} onRetry={reload} /> : null}
        {loading && all.length === 0 ? <ClaimsSkeleton rows={2} /> : null}
        <GuideTarget id={items.length ? 'queue-card' : 'queue'}>
        <GroupCard
          tone="amber"
          icon={STATUS_ICON.submitted}
          kicker={pluralise(items.length, 'claim')}
          title={onlyFlagged ? 'Flagged' : 'Submitted'}
          subtitle={items.length ? `${formatMoney(items.reduce((s, c) => s + worth(c), 0), currency)} in total` : undefined}
          trailing={
            items.length ? (
              <GuideTarget id="queue">
                <Chip label={allTicked ? 'Clear' : 'Select all'} onPress={tickAll} />
              </GuideTarget>
            ) : undefined
          }>
          {items.length === 0 && !loading ? (
            <>
              <View style={styles.emptyArt}>
                <InboxArt width={168} />
              </View>
              <EmptyNote>{onlyFlagged ? 'Nothing flagged. Every submitted claim is within policy.' : 'Nothing waiting for you. Claims land here when they reach your level, ready to tick and approve.'}</EmptyNote>
            </>
          ) : null}
          {items.map((c, i) => (
            <ClaimRow key={c.id} claim={c} index={i} showEmployee showStatus={false} stage="level" selected={selected.has(c.id)} onToggleSelect={toggle} last={i === items.length - 1} />
          ))}
        </GroupCard>
        </GuideTarget>
        {others.length > 0 ? (
          <View style={styles.others}>
            <GroupCard
              tone="sage"
              icon={{ ios: 'person.2.fill', android: 'group', web: 'group' }}
              kicker={pluralise(others.length, 'claim')}
              title="With others"
              subtitle="Tick one to step in for its approver">
              {others.map((c, i) => (
                <ClaimRow key={c.id} claim={c} index={i} showEmployee showStatus={false} selected={selected.has(c.id)} onToggleSelect={toggle} last={i === others.length - 1} />
              ))}
            </GroupCard>
          </View>
        ) : null}
      </>
      <Presence
        visible={chosen.length > 0 || notice !== null}
        y={24}
        style={[styles.bar, { backgroundColor: theme.surface, borderColor: theme.border, shadowColor: theme.shadow, bottom: width >= SidebarWidth ? Spacing.four : insets.bottom + 80 }]}>
        {notice ? (
          <ThemedText type="small" themeColor="textSecondary">
            {notice}
          </ThemedText>
        ) : null}
        {chosen.length > 0 ? (
          <>
            {rejecting ? <Field label="Reason for rejection" hint="The employee sees this word for word." value={note} onChangeText={setNote} placeholder="Tell the employee what to fix" autoFocus /> : null}
            <View style={styles.actions}>
              <ThemedText type="smallSemi" style={styles.summary} numberOfLines={2}>
                {pluralise(chosen.length, 'claim')} · {formatMoney(chosenAmount, currency)}
              </ThemedText>
              <Button title={rejecting ? 'Confirm reject' : 'Reject'} variant="danger" compact loading={busy && rejecting} disabled={busy || (rejecting && !note.trim())} onPress={() => decide('reject')} />
              {rejecting ? (
                <Button title="Cancel" variant="secondary" compact onPress={() => setRejecting(false)} />
              ) : (
                <Button title="Approve" compact icon={{ ios: 'checkmark', android: 'check', web: 'check' }} loading={busy} onPress={() => decide('approve')} />
              )}
            </View>
          </>
        ) : null}
      </Presence>
    </Screen>
  );
}

const styles = StyleSheet.create({
  grid: { gap: Spacing.three, paddingHorizontal: Spacing.three, paddingTop: Spacing.one },
  gridWide: { flexDirection: 'row' },
  cell: { flex: 1 },
  chips: { flexDirection: 'row', gap: Spacing.two },
  emptyArt: { alignItems: 'center', paddingTop: Spacing.two },
  others: { paddingTop: Spacing.three },
  bar: {
    position: 'absolute',
    left: Spacing.three,
    right: Spacing.three,
    borderRadius: Radius.medium,
    borderWidth: 1,
    padding: Spacing.three,
    gap: Spacing.two,
    shadowOpacity: 0.14,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 8,
  },
  actions: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  summary: { flex: 1 },
});
