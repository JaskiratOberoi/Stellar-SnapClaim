import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { Chip } from '@/components/chip';
import { Field, FieldGroup } from '@/components/field';
import { Card, EmptyNote, ErrorNote, Loading, Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Spacing, Tones, type ToneName } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { Reveal } from '@/motion/reveal';
import { Tap } from '@/motion/tap';
import { api, describeError, downloadFile } from '@/services/api';
import { formatDateTime, parseIsoDate, toIso } from '@/services/format';
import type { AuditEntry, FieldChange } from '@/services/types';

const GROUPS: { prefix: string; label: string; tone: ToneName }[] = [
  { prefix: '', label: 'Everything', tone: 'sage' },
  { prefix: 'claim.', label: 'Claims', tone: 'blue' },
  { prefix: 'approval.', label: 'Decisions', tone: 'indigo' },
  { prefix: 'receipt.', label: 'Receipts', tone: 'orange' },
  { prefix: 'allowance.', label: 'Daily allowance', tone: 'green' },
  { prefix: 'month.', label: 'Month-end', tone: 'green' },
  { prefix: 'accounts.', label: 'Accounts files', tone: 'tan' },
  { prefix: 'user.', label: 'People', tone: 'plum' },
  { prefix: 'policy.', label: 'Policy', tone: 'tan' },
  { prefix: 'auth.', label: 'Sign-ins', tone: 'amber' },
];

const PAGE = 50;

function toneFor(action: string): ToneName {
  if (action === 'approval.reject' || action === 'auth.login_failed' || action.endsWith('.delete') || action === 'user.deactivate' || action === 'allowance.unapprove') return 'pink';
  return GROUPS.find((g) => g.prefix && action.startsWith(g.prefix))?.tone ?? 'sage';
}

/** "Chrome on Windows" from what the browser or phone called itself. */
function device(ua: string): string {
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : null;
  const app = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /okhttp|Expo|SnapClaim/i.test(ua) ? 'The SnapClaim app' : null;
  return [app, os].filter(Boolean).join(' on ') || ua;
}

/** What an entry recorded beyond its one line: each field that changed, then the other plain facts. */
function facts(details: Record<string, unknown>): { changes: FieldChange[]; rest: [string, string][] } {
  const changes = Array.isArray(details.changes) ? (details.changes as FieldChange[]) : [];
  const rest: [string, string][] = [];
  for (const [key, value] of Object.entries(details)) {
    if (key === 'changes' || value === null || value === '' || typeof value === 'object') continue;
    const label = key.replace(/_/g, ' ');
    rest.push([label.charAt(0).toUpperCase() + label.slice(1), value === true ? 'Yes' : value === false ? 'No' : String(value)]);
  }
  return { changes, rest };
}

/** Every action anyone took, newest first: narrowed by kind, by a word or by dates, opened for the detail, and taken away as an Excel sheet. */
export default function AuditScreen() {
  const theme = useTheme();
  const [prefix, setPrefix] = useState('');
  const [query, setQuery] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [exporting, setExporting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fromDate = parseIsoDate(from);
  const toDate = parseIsoDate(to);
  const fromIso = fromDate ? toIso(fromDate) : '';
  const toIsoDay = toDate ? toIso(toDate) : '';
  const backwards = fromIso !== '' && toIsoDay !== '' && fromIso > toIsoDay;

  // The filters as the API takes them; the list and the Excel sheet use the same ones.
  const filters = useCallback(() => {
    const params = new URLSearchParams();
    if (prefix) params.set('prefix', prefix);
    if (query.trim()) params.set('q', query.trim());
    if (fromIso) params.set('from', fromIso);
    if (toIsoDay) params.set('to', toIsoDay);
    return params;
  }, [prefix, query, fromIso, toIsoDay]);

  const load = useCallback(
    async (offset: number, replace: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const params = filters();
        params.set('limit', String(PAGE));
        params.set('offset', String(offset));
        const page = await api<{ items: AuditEntry[]; total: number }>(`/api/v1/audit/?${params}`);
        setItems((prev) => (replace ? page.items : [...prev, ...page.items]));
        setTotal(page.total);
      } catch (err) {
        setError(describeError(err));
      } finally {
        setLoading(false);
      }
    },
    [filters],
  );

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      load(0, true);
    }, 250);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  const exportSheet = async () => {
    setExporting(true);
    setError(null);
    try {
      const params = filters().toString();
      await downloadFile(`/api/v1/audit/export.xlsx${params ? `?${params}` : ''}`, 'SnapClaim-audit-trail.xlsx');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Screen scroll title="Audit trail" subtitle="Every sign-in, claim, comment, decision, download and change, newest first. Tap an entry for what changed and where it was done from." back>
      <>
        <View style={styles.filters}>
          {GROUPS.map((g) => (
            <Chip key={g.prefix} label={g.label} tone={g.tone} selected={prefix === g.prefix} onPress={() => setPrefix(g.prefix)} />
          ))}
        </View>
        <View style={styles.search}>
          <Field label="Find" value={query} onChangeText={setQuery} placeholder="A name, a word from the entry, or a claim id" autoCapitalize="none" />
          <FieldGroup>
            <Field label="From" value={from} onChangeText={setFrom} placeholder="DD/MM/YYYY" keyboardType="numbers-and-punctuation" error={from && !fromDate ? 'Use DD/MM/YYYY' : null} />
            <Field label="To" value={to} onChangeText={setTo} placeholder="DD/MM/YYYY" keyboardType="numbers-and-punctuation" error={to && !toDate ? 'Use DD/MM/YYYY' : backwards ? 'Before the From date' : null} />
          </FieldGroup>
        </View>
        <View style={styles.bar}>
          <ThemedText type="small" themeColor="textSecondary" style={styles.count}>
            {loading && items.length === 0 ? 'Looking…' : total === 0 ? 'No entries' : total === 1 ? '1 entry' : `${total.toLocaleString('en-IN')} entries`}
            {prefix || query.trim() || fromIso || toIsoDay ? ' match' : ' in all'}
          </ThemedText>
          <Button title="Export Excel" variant="secondary" compact icon={{ ios: 'square.and.arrow.down', android: 'download', web: 'download' }} loading={exporting} disabled={exporting || total === 0} onPress={exportSheet} />
        </View>
        {error ? <ErrorNote message={error} onRetry={() => load(0, true)} /> : null}
        {items.length === 0 && !loading ? <EmptyNote>Nothing recorded for this filter.</EmptyNote> : null}
        {items.length > 0 ? (
          <Card style={styles.list}>
            {items.map((e, i) => {
              const t = Tones[toneFor(e.action)];
              const shown = open === e.id;
              const { changes, rest } = facts(e.details ?? {});
              return (
                <Reveal key={e.id} delay={Math.min(i, 8) * 25} y={6}>
                  <Tap
                    accessibilityRole="button"
                    aria-expanded={shown}
                    scale={0.995}
                    onPress={() => setOpen(shown ? null : e.id)}
                    style={({ pressed }) => [styles.row, { backgroundColor: pressed || shown ? theme.backgroundElement : 'transparent', borderBottomColor: theme.border, borderBottomWidth: i === items.length - 1 ? 0 : StyleSheet.hairlineWidth }]}>
                    <View style={styles.head}>
                      <View style={[styles.dot, { backgroundColor: t.base }]} />
                      <View style={styles.text}>
                        <ThemedText type="medium">{e.summary}</ThemedText>
                        <ThemedText type="small" themeColor="textMuted" numberOfLines={shown ? undefined : 1}>
                          {[e.actor_name || 'System', formatDateTime(e.created_at), changes.length > 0 && !shown ? `${changes.length} ${changes.length === 1 ? 'change' : 'changes'}` : null].filter(Boolean).join(' · ')}
                        </ThemedText>
                      </View>
                      <SymbolView name={shown ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' } : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }} size={18} tintColor={theme.textMuted} />
                    </View>
                    {shown ? (
                      <View style={styles.detail}>
                        {changes.map((c) => (
                          <Fact key={c.field} label={c.label} value={`${c.from || 'empty'} → ${c.to || 'empty'}`} />
                        ))}
                        {rest.map(([label, value]) => (
                          <Fact key={label} label={label} value={value} />
                        ))}
                        {e.entity_type && e.entity_id ? <Fact label="Record" value={`${e.entity_type} ${e.entity_id}`} /> : null}
                        <Fact label="From" value={e.ip ?? 'Not recorded'} />
                        {e.user_agent ? <Fact label="Device" value={device(e.user_agent)} /> : null}
                        <View style={[styles.pill, { backgroundColor: t.soft }]}>
                          <ThemedText type="caption" style={{ color: t.ink, fontWeight: 600 }}>
                            {e.action}
                          </ThemedText>
                        </View>
                      </View>
                    ) : null}
                  </Tap>
                </Reveal>
              );
            })}
          </Card>
        ) : null}
        {loading && items.length > 0 ? <Loading /> : null}
        <View style={styles.foot}>
          <ThemedText type="caption" themeColor="textMuted">
            {total ? `Showing ${items.length} of ${total.toLocaleString('en-IN')}` : ''}
          </ThemedText>
          {items.length < total ? <Button title="Load more" variant="secondary" compact onPress={() => load(items.length, false)} loading={loading} /> : null}
        </View>
      </>
    </Screen>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.fact}>
      <ThemedText type="caption" themeColor="textSecondary" style={styles.factLabel}>
        {label}
      </ThemedText>
      <ThemedText type="small" style={styles.factValue} selectable>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.one },
  search: { paddingHorizontal: Spacing.three, paddingTop: Spacing.three, gap: Spacing.three },
  bar: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, paddingHorizontal: Spacing.three, paddingTop: Spacing.three },
  count: { flex: 1 },
  list: { padding: 0, gap: 0, overflow: 'hidden', marginTop: Spacing.three },
  row: { gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two + Spacing.half },
  head: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  dot: { width: 8, height: 8, borderRadius: 4 },
  text: { flex: 1, gap: 2 },
  detail: { gap: Spacing.one, paddingLeft: 8 + Spacing.three, paddingBottom: Spacing.one },
  fact: { flexDirection: 'row', gap: Spacing.three },
  factLabel: { width: 96, paddingTop: 2 },
  factValue: { flex: 1 },
  pill: { alignSelf: 'flex-start', paddingHorizontal: Spacing.two, paddingVertical: Spacing.one, borderRadius: 999, marginTop: Spacing.one },
  foot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: Spacing.three, paddingVertical: Spacing.four },
});
