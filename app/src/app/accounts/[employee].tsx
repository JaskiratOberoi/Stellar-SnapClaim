import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState, type ComponentProps, type ReactNode } from 'react';
import { Platform, StyleSheet, useWindowDimensions, View } from 'react-native';

import { Button } from '@/components/button';
import { Field } from '@/components/field';
import { Card, EmptyNote, ErrorNote, Loading, Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Fonts, PhoneWidth, Radius, Spacing } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useTheme } from '@/hooks/use-theme';
import { CheckDraw } from '@/motion/check-draw';
import { Presence } from '@/motion/presence';
import { Reveal } from '@/motion/reveal';
import { Sheet } from '@/motion/sheet';
import { api, ApiError, describeError, downloadFile } from '@/services/api';
import { currentPeriod, formatDateTime, formatDay, formatMoneyExact, formatMonth, pluralise } from '@/services/format';
import type { AccountsSummary } from '@/services/types';

/**
 * Send to accounts: one person's approved claims for a month, laid out as the
 * table accounts will receive, with the two files that go with it: the table
 * as an Excel sheet, and a PDF of every claim with its receipt. The reviewer
 * reads it, opens the files if they like, adds a note, and sends; nothing is
 * mailed until they do.
 */
export default function SendToAccountsScreen() {
  const theme = useTheme();
  const wide = useWindowDimensions().width >= PhoneWidth;
  const params = useLocalSearchParams<{ employee: string; period?: string }>();
  const period = typeof params.period === 'string' && /^\d{4}-\d{2}$/.test(params.period) ? params.period : currentPeriod();
  const path = `/api/v1/months/${period}/accounts/${params.employee}`;
  const { data, error, loading, reload } = useRequest(() => api<AccountsSummary>(path), [path]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<{ to: string } | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  const money = (n: number) => formatMoneyExact(n, data?.currency);
  const month = formatMonth(period);

  const send = async () => {
    if (!data) return;
    setBusy(true);
    setProblem(null);
    try {
      const r = await api<{ to: string }>(path, { body: { note: note.trim() || null, expected_count: data.claim_count, expected_total: data.total } });
      setSent({ to: r.to });
    } catch (err) {
      setProblem(describeError(err));
      // The claims moved while this was open: show the table as it now stands.
      if (err instanceof ApiError && err.code === 'changed') reload();
    } finally {
      setBusy(false);
    }
  };

  const open = async (file: AccountsSummary['attachments'][number]) => {
    setOpening(file.kind);
    setProblem(null);
    try {
      await downloadFile(file.path, file.name);
    } catch (err) {
      setProblem(describeError(err));
    } finally {
      setOpening(null);
    }
  };

  const last = data?.last_sent ?? null;
  const bare = data ? data.rows.filter((r) => r.receipts === 0).length : 0;
  const unchanged = last !== null && data !== null && last.claim_count === data.claim_count && Math.abs(last.total_amount - data.total) < 0.005;

  return (
    <Sheet>
      <Screen title="Send to accounts" subtitle={data ? `${data.employee.full_name}, ${month}` : month} back scroll>
        {error ? <ErrorNote message={error} onRetry={reload} /> : null}
        {loading && !data ? <Loading /> : null}

        {sent && data ? (
          <View style={styles.done}>
            <CheckDraw size={72} />
            <Reveal delay={500} y={8}>
              <ThemedText type="serif" style={styles.centre}>
                Sent to accounts
              </ThemedText>
            </Reveal>
            <Reveal delay={600} y={8}>
              <ThemedText themeColor="textSecondary" style={styles.centre}>
                {`${data.employee.full_name}'s ${pluralise(data.claim_count, 'approved claim')} for ${month}, ${money(data.total)} in all, went to ${sent.to}, with the Excel sheet and the receipts PDF attached. If accounts reply, the reply comes to you.`}
              </ThemedText>
            </Reveal>
            <Reveal delay={700} y={8}>
              <Button title="Done" onPress={() => (router.canGoBack() ? router.back() : router.replace('/reports'))} />
            </Reveal>
          </View>
        ) : data ? (
          <View style={styles.body}>
            <Card style={styles.envelope}>
              <View style={styles.envelopeRow}>
                <ThemedText type="small" themeColor="textMuted" style={styles.envelopeLabel}>
                  To
                </ThemedText>
                <ThemedText type="small" style={[styles.envelopeValue, !data.to && { color: theme.danger }]} selectable>
                  {data.to ?? 'No accounts address set'}
                </ThemedText>
              </View>
              <View style={[styles.envelopeRow, styles.envelopeRule, { borderTopColor: theme.border }]}>
                <ThemedText type="small" themeColor="textMuted" style={styles.envelopeLabel}>
                  Subject
                </ThemedText>
                <ThemedText type="small" style={styles.envelopeValue}>
                  {data.subject}
                </ThemedText>
              </View>
            </Card>

            {data.rows.length === 0 ? (
              <Card>
                <EmptyNote>
                  Nothing is approved for {data.employee.full_name} in {month} yet, so there is nothing to send.
                  {data.pending ? ` ${pluralise(data.pending, 'claim')} still await approval.` : ''}
                </EmptyNote>
              </Card>
            ) : (
              <Card style={styles.table}>
                <View role="row" style={[styles.headRow, { backgroundColor: theme.backgroundElement }]}>
                  <ThemedText role="columnheader" type="caption" themeColor="textSecondary" style={[styles.th, styles.colDate]}>
                    Date
                  </ThemedText>
                  <ThemedText role="columnheader" type="caption" themeColor="textSecondary" style={[styles.th, styles.colClaim]}>
                    Claim
                  </ThemedText>
                  {wide ? (
                    <ThemedText role="columnheader" type="caption" themeColor="textSecondary" style={[styles.th, styles.colCategory]}>
                      Category
                    </ThemedText>
                  ) : null}
                  <ThemedText role="columnheader" type="caption" themeColor="textSecondary" style={[styles.th, styles.colAmount]}>
                    Amount
                  </ThemedText>
                </View>
                {data.rows.map((r) => (
                  <View key={r.claim_no} role="row" style={[styles.row, { borderTopColor: theme.border }]}>
                    <ThemedText role="cell" type="small" themeColor="textSecondary" style={styles.colDate}>
                      {formatDay(r.spent_on)}
                    </ThemedText>
                    <View role="cell" style={styles.colClaim}>
                      <ThemedText type="small">{r.title}</ThemedText>
                      <ThemedText type="caption" themeColor="textMuted">
                        {[`#${r.claim_no}`, wide ? null : r.category, r.vendor, r.receipts === 0 ? 'No receipt' : null].filter(Boolean).join(' · ')}
                      </ThemedText>
                    </View>
                    {wide ? (
                      <ThemedText role="cell" type="small" themeColor="textSecondary" style={styles.colCategory}>
                        {r.category}
                      </ThemedText>
                    ) : null}
                    <ThemedText role="cell" type="small" style={[styles.colAmount, styles.figure]}>
                      {money(r.amount)}
                    </ThemedText>
                  </View>
                ))}
                <View role="row" style={[styles.totalRow, { borderTopColor: theme.text }]}>
                  <ThemedText role="cell" type="smallSemi" style={styles.totalLabel}>
                    Total payable, {pluralise(data.claim_count, 'claim')}
                  </ThemedText>
                  <ThemedText role="cell" style={[styles.total, styles.figure]}>
                    {money(data.total)}
                  </ThemedText>
                </View>
              </Card>
            )}

            {data.rows.length > 0 ? (
              <Card style={styles.files}>
                <ThemedText type="caption" themeColor="textSecondary" style={styles.filesTitle}>
                  Attached to the mail
                </ThemedText>
                {data.attachments.map((file) => (
                  <View key={file.kind} style={[styles.file, { borderTopColor: theme.border }]}>
                    <SymbolView
                      name={file.kind === 'xlsx' ? { ios: 'tablecells', android: 'table_chart', web: 'table_chart' } : { ios: 'doc.richtext', android: 'picture_as_pdf', web: 'picture_as_pdf' }}
                      size={20}
                      tintColor={theme.textSecondary}
                    />
                    <View style={styles.fileText}>
                      <ThemedText type="small">{file.kind === 'xlsx' ? 'Excel summary' : 'Claims with receipts, PDF'}</ThemedText>
                      <ThemedText type="caption" themeColor="textMuted">
                        {file.kind === 'xlsx' ? 'Date, expense, type, amount, and whether a receipt is attached.' : 'One page for each receipt: the claim on top, the receipt below it.'}
                      </ThemedText>
                    </View>
                    <Button title={Platform.OS === 'web' ? 'Download' : 'Open'} variant="secondary" compact loading={opening === file.kind} disabled={opening !== null && opening !== file.kind} onPress={() => open(file)} />
                  </View>
                ))}
              </Card>
            ) : null}

            {bare > 0 ? (
              <Aside tone="warning" icon={{ ios: 'doc.questionmark', android: 'receipt_long', web: 'receipt_long' }}>
                {pluralise(bare, 'claim')} {bare === 1 ? 'has' : 'have'} no receipt. The Excel sheet marks {bare === 1 ? 'it' : 'them'} N and the PDF says so on {bare === 1 ? 'its page' : 'their pages'}.
              </Aside>
            ) : null}
            {data.pending > 0 && data.rows.length > 0 ? (
              <Aside tone="warning" icon={{ ios: 'clock', android: 'schedule', web: 'schedule' }}>
                {pluralise(data.pending, 'claim')} still awaiting approval ({money(data.pending_amount)}) {data.pending === 1 ? 'is' : 'are'} not in this table or the files. The mail says so.
              </Aside>
            ) : null}
            {last ? (
              <Aside tone={unchanged ? 'plain' : 'warning'} icon={{ ios: 'paperplane', android: 'send', web: 'send' }}>
                {unchanged
                  ? `Already sent on ${formatDateTime(last.sent_at)}${last.sent_by_name ? ` by ${last.sent_by_name}` : ''}. Sending again mails accounts a second copy.`
                  : `Sent on ${formatDateTime(last.sent_at)} with a total of ${money(last.total_amount)}. The claims have changed since, so this sends the table as it stands now.`}
              </Aside>
            ) : null}
            {!data.mail_ready ? (
              <Aside tone="danger" icon={{ ios: 'exclamationmark.triangle', android: 'warning', web: 'warning' }}>
                {data.to ? 'Email is not set up on the server yet, so this cannot be sent.' : 'No accounts email address is set on the server yet, so this cannot be sent.'} Ask whoever looks after the server.
              </Aside>
            ) : null}

            {data.rows.length > 0 && data.mail_ready ? (
              <>
                <View style={styles.note}>
                  <Field label="Note for accounts (optional)" value={note} onChangeText={setNote} placeholder="Anything they should know before paying" multiline maxLength={1000} />
                </View>
                <Presence visible={problem !== null} y={6}>
                  <ThemedText type="small" style={[styles.problem, { color: theme.danger, backgroundColor: theme.dangerSoft }]}>
                    {problem}
                  </ThemedText>
                </Presence>
                <View style={styles.actions}>
                  <Button title="Cancel" variant="ghost" disabled={busy} onPress={() => (router.canGoBack() ? router.back() : router.replace('/reports'))} />
                  <Button title={last ? 'Send again' : 'Send to accounts'} icon={{ ios: 'paperplane.fill', android: 'send', web: 'send' }} loading={busy} onPress={send} style={styles.send} />
                </View>
              </>
            ) : null}
          </View>
        ) : null}
      </Screen>
    </Sheet>
  );
}

/** A line beside the table that the sender should read before sending. */
function Aside({ tone, icon, children }: { tone: 'plain' | 'warning' | 'danger'; icon: ComponentProps<typeof SymbolView>['name']; children: ReactNode }) {
  const theme = useTheme();
  const ink = tone === 'warning' ? theme.warning : tone === 'danger' ? theme.danger : theme.textSecondary;
  const ground = tone === 'warning' ? theme.warningSoft : tone === 'danger' ? theme.dangerSoft : theme.backgroundElement;
  return (
    <View style={[styles.aside, { backgroundColor: ground }]}>
      <SymbolView name={icon} size={16} tintColor={ink} style={styles.asideIcon} />
      <ThemedText type="small" style={[styles.asideText, { color: ink }]}>
        {children}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: Spacing.three, paddingTop: Spacing.two },
  envelope: { gap: 0, paddingVertical: Spacing.one },
  envelopeRow: { flexDirection: 'row', gap: Spacing.three, paddingVertical: Spacing.two },
  envelopeRule: { borderTopWidth: StyleSheet.hairlineWidth },
  envelopeLabel: { width: 56 },
  envelopeValue: { flex: 1 },
  table: { padding: 0, gap: 0, overflow: 'hidden' },
  headRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two },
  th: { fontWeight: 600 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two + Spacing.half, borderTopWidth: StyleSheet.hairlineWidth },
  colDate: { width: 52 },
  colClaim: { flex: 1, gap: Spacing.half },
  colCategory: { width: 128 },
  colAmount: { minWidth: 88, textAlign: 'right' },
  figure: { fontVariant: ['tabular-nums'] },
  totalRow: { flexDirection: 'row', alignItems: 'baseline', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: Spacing.three, borderTopWidth: 1 },
  totalLabel: { flex: 1 },
  total: { fontFamily: Fonts.serif, fontSize: 22, lineHeight: 28 },
  files: { padding: 0, gap: 0, overflow: 'hidden' },
  filesTitle: { fontWeight: 600, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two },
  file: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two + Spacing.half, borderTopWidth: StyleSheet.hairlineWidth },
  fileText: { flex: 1, gap: Spacing.half },
  aside: { flexDirection: 'row', gap: Spacing.two, marginHorizontal: Spacing.three, padding: Spacing.three, borderRadius: Radius.small },
  asideIcon: { marginTop: 2 },
  asideText: { flex: 1 },
  note: { paddingHorizontal: Spacing.three },
  problem: { marginHorizontal: Spacing.three, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two, borderRadius: Radius.small, overflow: 'hidden' },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.three },
  send: { flexGrow: 1, maxWidth: 280 },
  done: { alignItems: 'center', gap: Spacing.three, paddingHorizontal: Spacing.four, paddingTop: Spacing.six },
  centre: { textAlign: 'center' },
});
