import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';

import { FilesCard } from '@/components/files-card';
import { Card, EmptyNote, ErrorNote, Loading, Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Fonts, PhoneWidth, Radius, Spacing, StatusTone, Tones } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useTheme } from '@/hooks/use-theme';
import { Presence } from '@/motion/presence';
import { Sheet } from '@/motion/sheet';
import { api } from '@/services/api';
import { currentPeriod, formatDay, formatMoneyExact, formatMonth, pluralise } from '@/services/format';
import type { ClaimStatus, PersonExport } from '@/services/types';

/** The status as the files word it. */
const WORD: Record<ClaimStatus, string> = { draft: 'Draft', submitted: 'Pending', approved: 'Approved', rejected: 'Rejected', cleared: 'Cleared' };

/**
 * Export: one person's month, and nobody else's. Every claim they submitted is
 * listed with where it stands (approved, pending or rejected), and the same
 * list downloads as an Excel sheet and as a PDF with a page for each receipt.
 * Only approved claims count toward the payable total.
 */
export default function ExportScreen() {
  const theme = useTheme();
  const wide = useWindowDimensions().width >= PhoneWidth;
  const params = useLocalSearchParams<{ employee: string; period?: string }>();
  const period = typeof params.period === 'string' && /^\d{4}-\d{2}$/.test(params.period) ? params.period : currentPeriod();
  const path = `/api/v1/months/${period}/export/${params.employee}`;
  const { data, error, loading, reload } = useRequest(() => api<PersonExport>(path), [path]);
  const [problem, setProblem] = useState<string | null>(null);

  const money = (n: number) => formatMoneyExact(n, data?.currency);
  const month = formatMonth(period);
  const first = data?.employee.full_name.split(' ')[0] ?? '';

  return (
    <Sheet>
      <Screen title="Export" subtitle={data ? `${data.employee.full_name}, ${month}` : month} back scroll>
        {error ? <ErrorNote message={error} onRetry={reload} /> : null}
        {loading && !data ? <Loading /> : null}

        {data ? (
          <View style={styles.body}>
            {data.rows.length === 0 ? (
              <Card>
                <EmptyNote>
                  {data.employee.full_name} submitted no claims in {month}, so there is nothing to export.
                </EmptyNote>
              </Card>
            ) : (
              <>
                <FilesCard
                  title={`${first}'s claims only, as files`}
                  files={data.files}
                  about={{
                    xlsx: 'Date, expense, type, amount, status, and whether a receipt is attached.',
                    pdf: 'The same list, then one page for each receipt: the claim on top, the receipt below it.',
                  }}
                  onProblem={setProblem}
                />
                <Presence visible={problem !== null} y={6}>
                  <ThemedText type="small" style={[styles.problem, { color: theme.danger, backgroundColor: theme.dangerSoft }]}>
                    {problem}
                  </ThemedText>
                </Presence>
                <Card style={styles.table}>
                  <View role="row" style={[styles.headRow, { backgroundColor: theme.backgroundElement }]}>
                    <ThemedText role="columnheader" type="caption" themeColor="textSecondary" style={[styles.th, styles.colDate]}>
                      Date
                    </ThemedText>
                    <ThemedText role="columnheader" type="caption" themeColor="textSecondary" style={[styles.th, styles.colClaim]}>
                      Claim
                    </ThemedText>
                    {wide ? (
                      <ThemedText role="columnheader" type="caption" themeColor="textSecondary" style={[styles.th, styles.colStatus]}>
                        Status
                      </ThemedText>
                    ) : null}
                    <ThemedText role="columnheader" type="caption" themeColor="textSecondary" style={[styles.th, styles.colAmount]}>
                      Amount
                    </ThemedText>
                  </View>
                  {data.rows.map((r) => {
                    const payable = r.status === 'approved' || r.status === 'cleared';
                    const ink = Tones[StatusTone[r.status]].ink;
                    return (
                      <View key={r.claim_no} role="row" style={[styles.row, { borderTopColor: theme.border }]}>
                        <ThemedText role="cell" type="small" themeColor="textSecondary" style={styles.colDate}>
                          {formatDay(r.spent_on)}
                        </ThemedText>
                        <View role="cell" style={styles.colClaim}>
                          <ThemedText type="small">{r.title}</ThemedText>
                          <ThemedText type="caption" themeColor="textMuted">
                            {[`#${r.claim_no}`, r.kind === 'allowance' ? null : r.category, r.vendor, r.receipts === 0 && r.kind !== 'allowance' ? 'No receipt' : null].filter(Boolean).join(' · ')}
                          </ThemedText>
                          {wide && payable ? null : (
                            <ThemedText type="caption" style={{ color: ink }}>
                              {[wide ? null : WORD[r.status], payable ? null : r.detail].filter(Boolean).join(' · ')}
                            </ThemedText>
                          )}
                        </View>
                        {wide ? (
                          <ThemedText role="cell" type="small" style={[styles.colStatus, { color: ink }]}>
                            {WORD[r.status]}
                          </ThemedText>
                        ) : null}
                        <ThemedText role="cell" type="small" style={[styles.colAmount, styles.figure, !payable && { color: theme.textMuted }]}>
                          {money(r.amount)}
                        </ThemedText>
                      </View>
                    );
                  })}
                  <View role="row" style={[styles.totalRow, { borderTopColor: theme.text }]}>
                    <ThemedText role="cell" type="smallSemi" style={styles.totalLabel}>
                      Total payable, {pluralise(data.payable_count, 'claim')} approved
                    </ThemedText>
                    <ThemedText role="cell" style={[styles.total, styles.figure]}>
                      {money(data.total)}
                    </ThemedText>
                  </View>
                  {data.pending > 0 ? (
                    <View role="row" style={styles.restRow}>
                      <ThemedText role="cell" type="small" themeColor="textSecondary" style={styles.totalLabel}>
                        Pending approval, {pluralise(data.pending, 'claim')}
                      </ThemedText>
                      <ThemedText role="cell" type="small" themeColor="textSecondary" style={styles.figure}>
                        {money(data.pending_amount)}
                      </ThemedText>
                    </View>
                  ) : null}
                  {data.rejected > 0 ? (
                    <View role="row" style={styles.restRow}>
                      <ThemedText role="cell" type="small" themeColor="textSecondary" style={styles.totalLabel}>
                        Rejected, {pluralise(data.rejected, 'claim')}
                      </ThemedText>
                      <ThemedText role="cell" type="small" themeColor="textSecondary" style={styles.figure}>
                        {money(data.rejected_amount)}
                      </ThemedText>
                    </View>
                  ) : null}
                  <View style={styles.tableFoot} />
                </Card>
              </>
            )}
          </View>
        ) : null}
      </Screen>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: Spacing.three, paddingTop: Spacing.two },
  table: { padding: 0, gap: 0, overflow: 'hidden' },
  headRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two },
  th: { fontWeight: 600 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two + Spacing.half, borderTopWidth: StyleSheet.hairlineWidth },
  colDate: { width: 52 },
  colClaim: { flex: 1, gap: Spacing.half },
  colStatus: { width: 96 },
  colAmount: { minWidth: 88, textAlign: 'right' },
  figure: { fontVariant: ['tabular-nums'] },
  totalRow: { flexDirection: 'row', alignItems: 'baseline', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.three, paddingBottom: Spacing.one, borderTopWidth: 1 },
  restRow: { flexDirection: 'row', alignItems: 'baseline', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: Spacing.half },
  tableFoot: { height: Spacing.two + Spacing.half },
  totalLabel: { flex: 1 },
  total: { fontFamily: Fonts.serif, fontSize: 22, lineHeight: 28 },
  problem: { marginHorizontal: Spacing.three, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two, borderRadius: Radius.small, overflow: 'hidden' },
});
