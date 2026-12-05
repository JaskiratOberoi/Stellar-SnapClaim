import { Image } from 'expo-image';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useRef, useState } from 'react';
import { Platform, StyleSheet, useWindowDimensions, View } from 'react-native';

import { Button } from '@/components/button';
import { Comments } from '@/components/comments';
import { Field } from '@/components/field';
import { FlagList } from '@/components/flag-list';
import { ReceiptZoom } from '@/components/receipt-zoom';
import { Card, ErrorNote, Loading, Screen, SectionTitle } from '@/components/screen';
import { StatCard } from '@/components/stat-card';
import { ThemedText } from '@/components/themed-text';
import { STATUS_ICON } from '@/constants/status';
import { PhoneWidth, Radius, Spacing, StatusTone } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useSession } from '@/hooks/use-session';
import { useTheme } from '@/hooks/use-theme';
import { CheckDraw } from '@/motion/check-draw';
import { Reveal } from '@/motion/reveal';
import { Tap } from '@/motion/tap';
import { api, describeError, downloadFile, receiptImageUrl } from '@/services/api';
import { formatDate, formatDateTime, formatMoney, formatNumber, receiptFileName, STATUS_LABEL } from '@/services/format';
import type { ClaimDetail } from '@/services/types';

const EVENT_LABEL: Record<string, string> = {
  created: 'Created',
  updated: 'Edited',
  submitted: 'Submitted for approval',
  withdrawn: 'Withdrawn to draft',
  level_approved: 'Approved, sent on',
  unapproved: 'Un-approved',
  offsite_asked: 'Asked for an offsite day',
  offsite_withdrawn: 'Took the ask back',
  offsite_approved: 'Offsite approved',
  offsite_rejected: 'Offsite not approved',
  offsite_set: 'Set to an offsite day',
  home_set: 'Set back to the home amount',
  approved: 'Approved',
  rejected: 'Rejected',
  cleared: 'Cleared at month-end',
  commented: 'Commented',
  replied: 'Replied to a comment',
  receipt_downloaded: 'Downloaded the receipt',
  exception_allowed: 'Allowed as an exception',
  exception_cleared: 'Exception no longer applies',
};

const LIMIT_CODES = ['over_claim_cap', 'over_month_cap'];

export default function ClaimDetailScreen() {
  const theme = useTheme();
  const { id, sent } = useLocalSearchParams<{ id: string; sent?: string }>();
  const { user } = useSession();
  // Opening the claim marks its comments as read, and the screen loads again whenever it comes back into view.
  // So the comments that were new on arrival are remembered here, and stay marked for the whole visit.
  const fresh = useRef(new Set<string>());
  const keepNew = (d: ClaimDetail): ClaimDetail => {
    for (const c of d.comments ?? []) if (c.is_new) fresh.current.add(c.id);
    return { ...d, comments: d.comments?.map((c) => ({ ...c, is_new: fresh.current.has(c.id) })) };
  };
  const { data, error, loading, reload, setData } = useRequest(() => api<ClaimDetail>(`/api/v1/claims/${id}`).then(keepNew), [id]);
  const wide = useWindowDimensions().width >= PhoneWidth;
  // Which of the claim's receipts is in the viewer.
  const [shown, setShown] = useState(0);
  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [rejecting, setRejecting] = useState(false);
  // The super admin writing why a claim above its limit is allowed.
  const [excepting, setExcepting] = useState(false);
  const [reason, setReason] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const run = async (key: string, fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(key);
    setActionError(null);
    try {
      await fn();
      if (after) after();
      else reload();
    } catch (err) {
      setActionError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  if (!data) {
    return (
      <Screen title="Claim" back>
        {error ? <ErrorNote message={error} onRetry={reload} /> : <Loading />}
      </Screen>
    );
  }

  const { claim, lines, receipts, events } = data;
  const comments = data.comments ?? [];
  const receipt = receipts[Math.min(shown, receipts.length - 1)];
  const receiptName = (i: number) => `Receipt-claim-${claim.claim_no}${receipts.length > 1 ? `-${i + 1}` : ''}`;
  const receiptAt = receipt ? receipts.indexOf(receipt) : 0;
  const mine = claim.employee.id === user?.id;
  const p = data.permissions;
  const editable = p.can_edit;
  const canDecide = p.can_decide;
  // One day's daily allowance: nothing to edit or attach; an administrator may take the day off or put it back.
  const allowance = claim.kind === 'allowance';
  // A day asked to be paid as offsite is with its approvers while staying approved at the home amount.
  const asked = allowance && claim.offsite_status === 'requested';
  const open = claim.status === 'submitted' || asked;
  // The approvers this claim passes through, in order, and where it is among them.
  const approvals = data.approvals ?? [];
  const levels = approvals.length;
  const at = claim.waiting_level;
  const after = approvals.find((a) => at !== null && a.level > at && a.status === 'pending');
  const standingIn = canDecide && claim.waiting_on_id !== null && claim.waiting_on_id !== user?.id;
  // Above a limit. The server sends this only to the claim's approvers and the administrators, never to whoever filed it.
  const limitFlags = claim.policy_flags.filter((f) => LIMIT_CODES.includes(f.code));
  const otherFlags = claim.policy_flags.filter((f) => !LIMIT_CODES.includes(f.code));
  // Not approved for good until the super admin allows it as an exception.
  const held = !!claim.over_limit && !claim.exception && claim.status === 'submitted';
  // Every approver has approved it and it is still waiting: it is with the super admin.
  const pastApprovers = claim.status === 'submitted' && !allowance && levels > 0 && at === null;
  const firstName = claim.employee.full_name.split(' ')[0];
  const turn = !canDecide
    ? null
    : held && !p.can_allow_exception && !after && !standingIn
      ? 'This is above the limit, so your approval does not approve it for good: after you it waits for the super admin.'
      : standingIn
      ? `This is waiting on ${claim.waiting_on_name}${levels > 1 ? `, level ${at} of ${levels}` : ''}. If you decide it now, that counts as their decision.`
      : levels < 2
        ? null
        : after
          ? `You are level ${at} of ${levels}. After your approval it goes to ${after.approver_name}.`
          : `You are the last of ${levels} approvers: your approval approves the claim.`;

  return (
    <Screen title={allowance && (asked || claim.place === 'offsite') ? 'Daily allowance, offsite' : claim.title} subtitle={`Claim #${claim.claim_no}${mine ? '' : ` · ${claim.employee.full_name}`}`} back scroll>
      <>
        {sent === '1' && claim.status === 'submitted' ? (
          <Reveal y={8} delay={120}>
            <View style={[styles.sent, { backgroundColor: theme.successSoft }]}>
              <CheckDraw size={48} tone="green" delay={320} />
              <View style={styles.sentText}>
                <ThemedText type="semibold" style={{ color: theme.success }}>
                  Sent for approval
                </ThemedText>
                <ThemedText type="small" style={{ color: theme.success }}>
                  {claim.waiting_on_name ? `${claim.waiting_on_name} will see it in Approvals${levels > 1 ? ` first; it needs ${levels} approvals in all` : ''}.` : 'It will show in Approvals.'} You will see the decision here.
                </ThemedText>
              </View>
            </View>
          </Reveal>
        ) : null}
        {sent === '1' && claim.status === 'approved' && levels === 0 && !allowance ? (
          <Reveal y={8} delay={120}>
            <View style={[styles.sent, { backgroundColor: theme.successSoft }]}>
              <CheckDraw size={48} tone="green" delay={320} />
              <View style={styles.sentText}>
                <ThemedText type="semibold" style={{ color: theme.success }}>
                  Submitted and approved
                </ThemedText>
                <ThemedText type="small" style={{ color: theme.success }}>
                  Your claims need no approval, so this one is approved already.
                </ThemedText>
              </View>
            </View>
          </Reveal>
        ) : null}
        <Reveal y={10}>
        <View style={styles.hero}>
          <StatCard
            tone={StatusTone[claim.status]}
            icon={STATUS_ICON[claim.status]}
            label={allowance && claim.status === 'rejected' ? 'Un-approved' : STATUS_LABEL[claim.status]}
            trailing={`Claim #${claim.claim_no}`}
            value={claim.amount}
            format={(n) => formatMoney(Math.round(n), claim.currency)}
            unit={formatDate(claim.spent_on)}
            note={[claim.category?.name ?? 'Uncategorised', claim.vendor].filter(Boolean).join(' · ')}
          />
        </View>
        <Card style={styles.facts}>
          <Meta label="Date" value={formatDate(claim.spent_on)} />
          <Meta label="Category" value={claim.category?.name ?? 'Uncategorised'} />
          {claim.vendor ? <Meta label="Vendor" value={claim.vendor} /> : null}
          {claim.tax_amount > 0 ? <Meta label="Tax included" value={formatMoney(claim.tax_amount, claim.currency)} /> : null}
          {!mine ? <Meta label="Employee" value={[claim.employee.full_name, claim.employee.employee_code, claim.employee.department].filter(Boolean).join(' · ')} /> : null}
          {claim.meal ? <Meta label="Meal" value={claim.meal.words} /> : null}
          {claim.notes ? <Meta label="Notes" value={claim.notes} /> : null}
          {allowance ? <Meta label="Paid at" value={claim.place === 'offsite' && !asked ? 'The offsite amount' : claim.amount_home == null ? 'Nothing yet' : 'The home amount'} /> : null}
          {allowance && claim.offsite_note ? <Meta label="Where" value={claim.offsite_note} /> : null}
          {asked ? <Meta label="Asked for" value={`${formatMoney(claim.offsite_amount ?? 0, claim.currency)} as an offsite day`} /> : null}
          {allowance && claim.offsite_status === 'rejected' && claim.offsite_reply ? <Meta label="Offsite not approved" value={claim.offsite_reply} /> : null}
          {claim.decision_note ? <Meta label={claim.status === 'rejected' ? (allowance ? 'Un-approved because' : 'Rejected because') : 'Approver note'} value={`${claim.decision_note} — ${claim.decided_by_name ?? ''}`} /> : null}
        </Card>
        </Reveal>

        {claim.status !== 'draft' && levels > 0 ? (
          <>
            <SectionTitle>{allowance ? 'Offsite approval' : levels > 1 ? `Approval, ${levels} levels` : 'Approval'}</SectionTitle>
            <Card style={styles.steps}>
              {approvals.map((a, i) => {
                const current = open && a.level === at;
                const ink = a.status === 'approved' ? theme.success : a.status === 'rejected' ? theme.danger : current ? theme.warning : theme.textMuted;
                const ground = a.status === 'approved' ? theme.successSoft : a.status === 'rejected' ? theme.dangerSoft : current ? theme.warningSoft : theme.backgroundElement;
                const when = a.decided_at ? formatDateTime(a.decided_at) : '';
                const state =
                  a.status === 'approved'
                    ? `Approved ${when}${a.decided_by_name ? `, by ${a.decided_by_name} for them` : ''}`
                    : a.status === 'rejected'
                      ? `Rejected ${when}${a.decided_by_name ? `, by ${a.decided_by_name} for them` : ''}`
                      : current
                        ? a.approver_id === user?.id ? 'Waiting on you now' : 'Waiting on them now'
                        : open
                          ? `After level ${a.level - 1}`
                          : 'Not reached';
                return (
                  <View key={a.level} style={[styles.step, { borderTopColor: theme.border, borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth }]}>
                    <View style={[styles.stepMark, { backgroundColor: ground }]}>
                      {a.status === 'approved' ? (
                        <SymbolView name={{ ios: 'checkmark', android: 'check', web: 'check' }} size={14} tintColor={ink} />
                      ) : a.status === 'rejected' ? (
                        <SymbolView name={{ ios: 'xmark', android: 'close', web: 'close' }} size={14} tintColor={ink} />
                      ) : (
                        <ThemedText type="caption" style={{ color: ink, fontWeight: 600 }}>
                          {a.level}
                        </ThemedText>
                      )}
                    </View>
                    <View style={styles.stepText}>
                      <ThemedText type="medium" numberOfLines={1}>
                        {a.approver_name}
                      </ThemedText>
                      <ThemedText type="small" style={{ color: a.status === 'pending' && !current ? theme.textMuted : ink }}>
                        {state}
                      </ThemedText>
                      {a.note && a.status === 'approved' ? (
                        <ThemedText type="small" themeColor="textSecondary">
                          {a.note}
                        </ThemedText>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </Card>
          </>
        ) : open ? (
          <ThemedText type="small" themeColor="textSecondary" style={styles.hint}>
            No approver is set for {mine ? 'you' : claim.employee.full_name}, so this waits for the super admin.
          </ThemedText>
        ) : null}
        {pastApprovers ? (
          <ThemedText type="small" themeColor="textSecondary" style={styles.hint}>
            {mine && !claim.over_limit
              ? `${levels > 1 ? 'Your approvers have' : 'Your approver has'} approved this. It is waiting for a final approval from the super admin.`
              : `${levels > 1 ? 'Its approvers have' : 'Its approver has'} approved it. It is with the super admin now.`}
          </ThemedText>
        ) : null}

        {limitFlags.length > 0 ? (
          <>
            <SectionTitle>Above the limit</SectionTitle>
            <FlagList flags={limitFlags} />
            {claim.exception ? (
              <View style={[styles.exception, { backgroundColor: theme.successSoft }]}>
                <SymbolView name={{ ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }} size={18} tintColor={theme.success} />
                <View style={styles.exceptionText}>
                  <ThemedText type="smallSemi" style={{ color: theme.success }}>
                    Allowed as an exception{claim.exception.by_name ? ` by ${claim.exception.by_name}` : ''} · {formatDateTime(claim.exception.at)}
                  </ThemedText>
                  <ThemedText type="small" style={{ color: theme.success }}>
                    {claim.exception.note}
                  </ThemedText>
                </View>
              </View>
            ) : null}
            {claim.over_limit && !mine ? (
              <ThemedText type="small" themeColor="textSecondary" style={styles.hint}>
                {held
                  ? `${p.can_allow_exception ? 'It is not approved for good until you allow it as an exception, with a reason, or reject it.' : 'It is not approved for good until the super admin allows it as an exception, or rejects it.'} `
                  : ''}
                {firstName} is not told that it is above the limit{claim.exception ? ', or about the exception' : ''}.
              </ThemedText>
            ) : null}
          </>
        ) : null}

        {otherFlags.length > 0 ? (
          <>
            <SectionTitle>Policy flags</SectionTitle>
            <FlagList flags={otherFlags} />
          </>
        ) : null}

        {allowance ? (
          <ThemedText type="small" themeColor="textSecondary" style={styles.hint}>
            {claim.status === 'rejected'
              ? 'This day is on the sheet but not paid.'
              : asked
                ? claim.amount_home == null
                  ? 'This day has no home allowance, so it is paid only once the offsite ask is approved.'
                  : `Until the offsite ask is approved, this day stays at the home amount, ${formatMoney(claim.amount, claim.currency)}.`
                : claim.place === 'offsite'
                  ? 'This day is paid at the offsite amount. It needs no receipt.'
                  : 'The daily allowance goes on the sheet by itself each day, already approved. It needs no receipt.'}
          </ThemedText>
        ) : (
          <SectionTitle>Receipts</SectionTitle>
        )}
        {allowance ? null : receipts.length === 0 ? (
          <ThemedText type="small" themeColor="textSecondary" style={styles.hint}>
            No receipt attached.
          </ThemedText>
        ) : (
          <View style={styles.receipts}>
            {receipt.content_type === 'application/pdf' ? (
              <View style={[styles.pdfBox, { backgroundColor: theme.backgroundElement }]}>
                <SymbolView name={{ ios: 'doc.richtext', android: 'picture_as_pdf', web: 'picture_as_pdf' }} size={40} tintColor={theme.textSecondary} />
                <ThemedText type="small" themeColor="textSecondary">
                  This receipt is a PDF. Open it to read it.
                </ThemedText>
              </View>
            ) : (
              <ReceiptZoom key={receipt.id} uri={receiptImageUrl(receipt.id)} height={wide ? 560 : 420} />
            )}
            <View style={styles.receiptBar}>
              <ThemedText type="small" themeColor="textSecondary" style={styles.receiptHint}>
                {receipts.length > 1 ? `Receipt ${receiptAt + 1} of ${receipts.length}. ` : ''}
                {receipt.content_type === 'application/pdf'
                  ? ''
                  : Platform.OS !== 'web'
                    ? 'Open it full screen to look closer.'
                    : wide
                      ? 'Move the pointer over the receipt to zoom into the print; click to go closer.'
                      : 'Tap the receipt to zoom in, drag to move around, tap again to zoom out.'}
              </ThemedText>
              <View style={styles.receiptButtons}>
                <Button
                  title={receipt.content_type === 'application/pdf' ? 'Open' : 'Full screen'}
                  variant="secondary"
                  compact
                  icon={{ ios: 'arrow.up.left.and.arrow.down.right', android: 'open_in_full', web: 'open_in_full' }}
                  onPress={() => router.push({ pathname: '/receipt/[id]', params: { id: receipt.id, name: receiptName(receiptAt) } })}
                />
                <Button
                  title="Download"
                  variant="secondary"
                  compact
                  icon={{ ios: 'square.and.arrow.down', android: 'download', web: 'download' }}
                  loading={busy === 'download'}
                  disabled={busy !== null}
                  onPress={() => run('download', () => downloadFile(`/api/v1/receipts/${receipt.id}/download`, receiptFileName(receipt, receiptName(receiptAt))))}
                />
              </View>
            </View>
            {receipts.length > 1 ? (
              <View style={styles.thumbs}>
                {receipts.map((r, i) => (
                  <Tap
                    key={r.id}
                    scale={0.95}
                    accessibilityRole="button"
                    accessibilityLabel={`Show receipt ${i + 1}`}
                    aria-selected={i === receiptAt}
                    onPress={() => setShown(i)}
                    style={[styles.thumb, { backgroundColor: theme.backgroundElement, borderColor: i === receiptAt ? theme.accentStrong : 'transparent' }]}>
                    {r.content_type === 'application/pdf' ? (
                      <View style={styles.pdf}>
                        <SymbolView name={{ ios: 'doc.richtext', android: 'picture_as_pdf', web: 'picture_as_pdf' }} size={22} tintColor={theme.textSecondary} />
                        <ThemedText type="caption" themeColor="textSecondary">
                          PDF
                        </ThemedText>
                      </View>
                    ) : (
                      <Image source={{ uri: receiptImageUrl(r.id) }} style={styles.flex} contentFit="cover" />
                    )}
                  </Tap>
                ))}
              </View>
            ) : null}
          </View>
        )}

        {lines.length > 0 ? (
          <>
            <SectionTitle>Line items</SectionTitle>
            <Card style={styles.lines}>
              {lines.map((l, i) => (
                <View key={l.id ?? i} style={styles.line}>
                  <ThemedText style={styles.lineDesc} numberOfLines={2}>
                    {l.description}
                  </ThemedText>
                  {l.quantity && l.quantity !== 1 ? (
                    <ThemedText type="small" themeColor="textSecondary">
                      × {formatNumber(l.quantity)}
                    </ThemedText>
                  ) : null}
                  <ThemedText style={styles.lineAmt}>{formatMoney(l.amount, claim.currency)}</ThemedText>
                </View>
              ))}
            </Card>
          </>
        ) : null}

        {p.can_comment ? (
          <>
            <SectionTitle>{comments.length > 0 ? `Comments (${comments.length})` : 'Comments'}</SectionTitle>
            <Comments
              claimId={claim.id}
              comments={comments}
              receiptIds={receipts.map((r) => r.id)}
              reader={mine ? 'whoever reviews this claim' : claim.employee.full_name.split(' ')[0]}
              onPosted={(d) => setData(keepNew(d))}
              onShowReceipt={setShown}
            />
          </>
        ) : null}

        {actionError ? <ErrorNote message={actionError} /> : null}

        {editable || (mine && claim.status === 'submitted') || canDecide || p.can_allow_exception || p.can_unapprove || p.can_reapprove ? <SectionTitle>Actions</SectionTitle> : null}
        {p.can_unapprove ? (
          <View style={styles.decide}>
            <View style={styles.turn}>
              <Field label="Reason (optional)" value={note} onChangeText={setNote} placeholder="On leave, for example" />
            </View>
            <View style={styles.actions}>
              <Button title="Un-approve this day" variant="danger" loading={busy === 'unapprove'} disabled={busy !== null} onPress={() => run('unapprove', () => api(`/api/v1/claims/${claim.id}/unapprove`, { method: 'POST', body: { note: note.trim() || null } }))} />
            </View>
          </View>
        ) : null}
        {p.can_reapprove ? (
          <View style={styles.actions}>
            <Button title="Approve this day again" icon={{ ios: 'checkmark', android: 'check', web: 'check' }} loading={busy === 'reapprove'} disabled={busy !== null} onPress={() => run('reapprove', () => api(`/api/v1/claims/${claim.id}/reapprove`, { method: 'POST', body: {} }))} />
          </View>
        ) : null}
        {editable ? (
          <View style={styles.actions}>
            <Button title={mine ? 'Edit' : 'Edit as approver'} variant="secondary" icon={{ ios: 'pencil', android: 'edit', web: 'edit' }} onPress={() => router.push({ pathname: '/claim/new', params: { id: claim.id } })} />
            {p.can_submit ? <Button title="Submit" icon={{ ios: 'paperplane.fill', android: 'send', web: 'send' }} loading={busy === 'submit'} disabled={busy !== null} onPress={() => run('submit', () => api(`/api/v1/claims/${claim.id}/submit`, { method: 'POST' }))} /> : null}
            {p.can_delete ? (
            <Button
              title={confirmDelete ? 'Confirm delete' : 'Delete'}
              variant={confirmDelete ? 'danger' : 'ghost'}
              loading={busy === 'delete'}
              disabled={busy !== null}
              onPress={() => (confirmDelete ? run('delete', () => api(`/api/v1/claims/${claim.id}`, { method: 'DELETE' }), () => router.back()) : setConfirmDelete(true))}
            />
            ) : null}
          </View>
        ) : null}
        {p.can_withdraw ? (
          <View style={styles.actions}>
            <Button title="Withdraw to draft" variant="secondary" loading={busy === 'withdraw'} disabled={busy !== null} onPress={() => run('withdraw', () => api(`/api/v1/claims/${claim.id}/withdraw`, { method: 'POST' }))} />
          </View>
        ) : null}
        {canDecide ? (
          <View style={styles.decide}>
            {turn ? (
              <ThemedText type="small" themeColor="textSecondary" style={styles.turn}>
                {turn}
              </ThemedText>
            ) : null}
            {rejecting ? (
              <View style={styles.turn}>
                <Field label="Reason for rejection" value={note} onChangeText={setNote} placeholder="Tell the employee what to fix" autoFocus />
              </View>
            ) : null}
            {excepting && p.approve_needs_reason ? (
              <View style={styles.turn}>
                <Field label="Why is this allowed above the limit?" hint={`Kept with the exception and in the audit trail. ${firstName} does not see it.`} value={reason} onChangeText={setReason} placeholder="Client visit, agreed beforehand" autoFocus />
              </View>
            ) : null}
            <View style={styles.actions}>
              <Button
                title={rejecting ? 'Confirm reject' : 'Reject'}
                variant="danger"
                loading={busy === 'reject'}
                disabled={busy !== null || (rejecting && !note.trim())}
                onPress={() => (rejecting ? run('reject', () => api('/api/v1/approvals/decide', { body: { claim_ids: [claim.id], decision: 'reject', note: note.trim() } })) : setRejecting(true))}
              />
              {rejecting ? (
                <Button title="Cancel" variant="secondary" onPress={() => setRejecting(false)} />
              ) : p.approve_needs_reason ? (
                // Their approval is the last one this claim needs, and it is above its limit: approving it is allowing it.
                <>
                  <Button
                    title={excepting ? 'Allow and approve' : 'Allow as an exception'}
                    icon={{ ios: 'checkmark.seal', android: 'verified', web: 'verified' }}
                    loading={busy === 'approve'}
                    disabled={busy !== null || (excepting && !reason.trim())}
                    onPress={() => (excepting ? run('approve', () => api('/api/v1/approvals/decide', { body: { claim_ids: [claim.id], decision: 'approve', note: reason.trim() } }).then(() => setExcepting(false))) : setExcepting(true))}
                  />
                  {excepting ? <Button title="Cancel" variant="secondary" onPress={() => setExcepting(false)} /> : null}
                </>
              ) : (
                <Button
                  title="Approve"
                  icon={{ ios: 'checkmark', android: 'check', web: 'check' }}
                  loading={busy === 'approve'}
                  disabled={busy !== null}
                  onPress={() => run('approve', () => api('/api/v1/approvals/decide', { body: { claim_ids: [claim.id], decision: 'approve', note: note.trim() || null } }))}
                />
              )}
            </View>
          </View>
        ) : null}
        {p.can_allow_exception && !p.approve_needs_reason ? (
          // Still with its approvers: the super admin can allow the exception ahead of them, and their approval then approves it.
          <View style={styles.decide}>
            <ThemedText type="small" themeColor="textSecondary" style={styles.turn}>
              You can allow this above the limit now. It still goes through {levels - (at ?? levels) > 0 ? 'its approvers' : 'its approver'}, and the last approval then approves it for good.
            </ThemedText>
            {excepting ? (
              <View style={styles.turn}>
                <Field label="Why is this allowed above the limit?" hint={`Kept with the exception and in the audit trail. ${firstName} does not see it.`} value={reason} onChangeText={setReason} placeholder="Client visit, agreed beforehand" autoFocus />
              </View>
            ) : null}
            <View style={styles.actions}>
              <Button
                title={excepting ? 'Allow the exception' : 'Allow as an exception'}
                variant={excepting ? 'primary' : 'secondary'}
                icon={{ ios: 'checkmark.seal', android: 'verified', web: 'verified' }}
                loading={busy === 'exception'}
                disabled={busy !== null || (excepting && !reason.trim())}
                onPress={() => (excepting ? run('exception', () => api(`/api/v1/claims/${claim.id}/exception`, { body: { note: reason.trim() } }).then(() => setExcepting(false))) : setExcepting(true))}
              />
              {excepting ? <Button title="Cancel" variant="secondary" onPress={() => setExcepting(false)} /> : null}
            </View>
          </View>
        ) : null}

        <SectionTitle>History</SectionTitle>
        <View style={styles.timeline}>
          {events.map((e) => (
            <View key={e.id} style={styles.event}>
              <View style={[styles.dot, { backgroundColor: e.action === 'rejected' || e.action === 'unapproved' ? theme.danger : e.action === 'approved' || e.action === 'level_approved' || e.action === 'cleared' || e.action === 'exception_allowed' ? theme.success : theme.textSecondary }]} />
              <View style={styles.eventText}>
                <ThemedText type="small">
                  {EVENT_LABEL[e.action] ?? e.action}
                  {e.actor_name ? ` · ${e.actor_name}` : ''}
                </ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  {formatDateTime(e.created_at)}
                  {e.note && !e.details?.changes?.length ? ` · ${e.note}` : ''}
                </ThemedText>
                {e.details?.changes?.map((c) => (
                  <ThemedText key={c.field} type="small" themeColor="textSecondary">
                    {c.label}: {c.from || 'empty'} → {c.to || 'empty'}
                  </ThemedText>
                ))}
                {e.ip ? (
                  <ThemedText type="caption" themeColor="textMuted">
                    From {e.ip}
                  </ThemedText>
                ) : null}
              </View>
            </View>
          ))}
        </View>
        {loading ? <Loading /> : null}
      </>
    </Screen>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.meta}>
      <ThemedText type="label" themeColor="textSecondary" style={styles.metaLabel}>
        {label}
      </ThemedText>
      <ThemedText type="small" style={styles.metaValue}>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  hero: { marginTop: Spacing.two, marginHorizontal: Spacing.three },
  sent: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, marginTop: Spacing.two, marginHorizontal: Spacing.three, padding: Spacing.three, borderRadius: Radius.medium },
  sentText: { flex: 1, gap: Spacing.half },
  facts: { marginTop: Spacing.three },
  meta: { flexDirection: 'row', gap: Spacing.three, paddingVertical: Spacing.one },
  metaLabel: { width: 120 },
  metaValue: { flex: 1 },
  hint: { paddingHorizontal: Spacing.three, paddingTop: Spacing.two },
  exception: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.two, marginHorizontal: Spacing.three, marginTop: Spacing.two, padding: Spacing.two + Spacing.half, borderRadius: Radius.small },
  exceptionText: { flex: 1, gap: 2 },
  receipts: { gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.two },
  pdfBox: { height: 180, borderRadius: Radius.medium, alignItems: 'center', justifyContent: 'center', gap: Spacing.two, padding: Spacing.three },
  receiptBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two },
  receiptHint: { flexGrow: 1, flexShrink: 1, flexBasis: 220 },
  receiptButtons: { flexDirection: 'row', gap: Spacing.two },
  thumbs: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  thumb: { width: 64, height: 80, borderRadius: Radius.small, overflow: 'hidden', borderWidth: 2 },
  pdf: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: Spacing.one },
  lines: { gap: Spacing.two },
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  lineDesc: { flex: 1 },
  lineAmt: { fontWeight: 600 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.two },
  decide: { gap: Spacing.two, paddingTop: Spacing.two },
  turn: { paddingHorizontal: Spacing.three },
  steps: { gap: 0, paddingVertical: Spacing.one },
  step: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.three, paddingVertical: Spacing.two + Spacing.half },
  stepMark: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginTop: 2 },
  stepText: { flex: 1, gap: 2 },
  timeline: { paddingHorizontal: Spacing.three, paddingTop: Spacing.two, gap: Spacing.two },
  event: { flexDirection: 'row', gap: Spacing.two, alignItems: 'flex-start' },
  dot: { width: 8, height: 8, borderRadius: 4, marginTop: 6 },
  eventText: { flex: 1 },
});
