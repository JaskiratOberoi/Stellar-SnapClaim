import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { Chip } from '@/components/chip';
import { Field, FieldGroup } from '@/components/field';
import { ErrorNote, Loading, Screen } from '@/components/screen';
import { SettingsSection } from '@/components/settings-section';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useSession } from '@/hooks/use-session';
import { useTheme } from '@/hooks/use-theme';
import { Presence } from '@/motion/presence';
import { api, describeError } from '@/services/api';
import { formatNumber } from '@/services/format';
import type { Category, Grade, PolicyRule, User } from '@/services/types';

/** The whole policy as the super admin's screen reads it: the rules for everyone (items), every rule (rules), and the grades. */
type Policy = { items: PolicyRule[]; rules: PolicyRule[]; grades: Grade[] };

/** Whose limits are being edited: everyone's, one grade's, or one person's. */
type Scope = { kind: 'everyone' } | { kind: 'grade'; id: string } | { kind: 'person'; id: string };

type Row = { category_id: string | null; name: string; max_per_claim: string; max_per_month: string; receipt_required_above: string; max_days_to_submit: string; notes: string };
type Limit = 'max_per_claim' | 'max_per_month';

const str = (n: number | null | undefined) => (n === null || n === undefined ? '' : String(n));
const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(/[^\d.]/g, '')) || 0);
const people = (n: number) => (n === 1 ? '1 person' : `${n} people`);
const scopeKey = (s: Scope) => (s.kind === 'everyone' ? 'everyone' : `${s.kind}:${s.id}`);

export default function PolicyScreen() {
  const theme = useTheme();
  const { categories } = useSession();
  const policy = useRequest(() => api<Policy>('/api/v1/admin/policy'), []);
  const everybody = useRequest(() => api<{ items: User[] }>('/api/v1/users'), []);
  const [scope, setScope] = useState<Scope>({ kind: 'everyone' });
  // Naming a new grade, and choosing a person who has no limits of their own yet.
  const [naming, setNaming] = useState(false);
  const [newName, setNewName] = useState('');
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const data = policy.data;
  if (!data) {
    return (
      <Screen title="Spending policy" back>
        {policy.error ? <ErrorNote message={policy.error} onRetry={policy.reload} /> : <Loading />}
      </Screen>
    );
  }

  const users = everybody.data?.items ?? [];
  const everyone = data.items;
  // The people who have limits of their own, by name; and whoever is being given some now.
  const limited = [...new Map(data.rules.filter((r) => r.user_id).map((r) => [r.user_id!, r.user_name ?? 'Someone'])).entries()];
  const chosenPerson = scope.kind === 'person' && !limited.some(([id]) => id === scope.id) ? users.find((u) => u.id === scope.id) : null;
  const grade = scope.kind === 'grade' ? data.grades.find((g) => g.id === scope.id) : undefined;
  const person = scope.kind === 'person' ? users.find((u) => u.id === scope.id) : undefined;
  const personName = scope.kind === 'person' ? (person?.full_name ?? limited.find(([id]) => id === scope.id)?.[1] ?? 'This person') : '';
  const own = scope.kind === 'everyone' ? everyone : data.rules.filter((r) => (scope.kind === 'grade' ? r.grade_id === scope.id : r.user_id === scope.id));
  // What applies where this scope sets nothing, from the nearest outward: a person falls back to their grade, then to everyone.
  const personGrade = person?.grade_id ? data.rules.filter((r) => r.grade_id === person.grade_id) : [];
  const wider = scope.kind === 'grade' ? [everyone] : scope.kind === 'person' ? [personGrade, everyone] : [];

  const choose = (next: Scope) => {
    setScope(next);
    setNaming(false);
    setPicking(false);
    setProblem(null);
  };

  const addGrade = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const made = await api<Grade>('/api/v1/admin/grades', { body: { name: newName.trim() } });
      policy.setData({ ...data, grades: [...data.grades, made] });
      setNewName('');
      choose({ kind: 'grade', id: made.id });
    } catch (err) {
      setProblem(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      scroll
      title="Spending policy"
      subtitle="Limits for everyone, for a grade, or for one person. The most particular limit that is set applies: the person's own, then their grade's, then everyone's. A claim above its limit is still filed; it waits for you to allow it or reject it."
      back>
      <>
        <SettingsSection first title="Limits for" description="Choose whose limits to set. Grades are the levels you place people in under People.">
          <View style={styles.chips}>
            <Chip label="Everyone" selected={scope.kind === 'everyone'} onPress={() => choose({ kind: 'everyone' })} />
            {data.grades.map((g) => (
              <Chip key={g.id} label={`${g.name} · ${g.people}`} tone="indigo" selected={scope.kind === 'grade' && scope.id === g.id} onPress={() => choose({ kind: 'grade', id: g.id })} />
            ))}
            <Chip label="New grade" tone="indigo" icon={{ ios: 'plus', android: 'add', web: 'add' }} onPress={() => { setNaming(!naming); setPicking(false); setProblem(null); }} />
          </View>
          <Presence visible={naming} y={6}>
            <View style={styles.inline}>
              <View style={styles.grow}>
                <Field label="Name of the grade" value={newName} onChangeText={setNewName} placeholder="Executive, Manager, Field staff" autoFocus onSubmitEditing={() => (newName.trim() ? addGrade() : undefined)} />
              </View>
              <Button title="Add grade" compact loading={busy} disabled={!newName.trim()} onPress={addGrade} />
            </View>
          </Presence>
          <ThemedText type="label" themeColor="textMuted">
            One person
          </ThemedText>
          <View style={styles.chips}>
            {limited.map(([id, name]) => (
              <Chip key={id} label={name} tone="plum" selected={scope.kind === 'person' && scope.id === id} onPress={() => choose({ kind: 'person', id })} />
            ))}
            {chosenPerson ? <Chip label={chosenPerson.full_name} tone="plum" selected onPress={() => undefined} /> : null}
            <Chip label={limited.length || chosenPerson ? 'Someone else' : 'Choose a person'} tone="plum" icon={{ ios: 'plus', android: 'add', web: 'add' }} onPress={() => { setPicking(!picking); setNaming(false); setProblem(null); }} />
          </View>
          <Presence visible={picking} y={6}>
            <View style={styles.chips}>
              {users
                .filter((u) => u.is_active && u.role !== 'super_admin' && !limited.some(([id]) => id === u.id))
                .map((u) => (
                  <Chip key={u.id} label={u.full_name} onPress={() => choose({ kind: 'person', id: u.id })} />
                ))}
            </View>
          </Presence>
          {problem ? (
            <ThemedText type="small" style={{ color: theme.danger }}>
              {problem}
            </ThemedText>
          ) : null}
        </SettingsSection>

        <ScopeEditor
          key={`${scopeKey(scope)}:${grade?.name ?? ''}`}
          scope={scope}
          title={scope.kind === 'everyone' ? 'Everyone' : scope.kind === 'grade' ? (grade?.name ?? 'Grade') : personName}
          grade={grade}
          personGradeName={person?.grade_name ?? null}
          categories={categories}
          own={own}
          wider={wider}
          onSaved={(next) => policy.setData(next)}
          onRemoved={() => {
            choose({ kind: 'everyone' });
            policy.reload();
          }}
        />
      </>
    </Screen>
  );
}

type EditorProps = {
  scope: Scope;
  title: string;
  grade?: Grade;
  personGradeName: string | null;
  categories: Category[];
  own: PolicyRule[];
  wider: PolicyRule[][];
  onSaved: (policy: Policy) => void;
  onRemoved: () => void;
};

/** The table of limits for one scope. It is remounted whenever the scope changes, so what is typed always belongs to the scope on screen. */
function ScopeEditor({ scope, title, grade, personGradeName, categories, own, wider, onSaved, onRemoved }: EditorProps) {
  const theme = useTheme();
  const { refresh } = useSession();
  const everyone = scope.kind === 'everyone';
  const [rows, setRows] = useState<Row[]>(() => {
    const byCat = new Map(own.map((r) => [r.category_id ?? null, r]));
    return [toRow(null, everyone ? 'Company-wide' : 'Every category', byCat.get(null)), ...categories.map((c) => toRow(c.id, c.name, byCat.get(c.id)))];
  });
  const [name, setName] = useState(grade?.name ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);

  const update = (i: number, patch: Partial<Row>) => setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  // The limit that applies where this row is left blank: this scope's own general row, then each wider scope's.
  const inherited = (categoryId: string | null, field: Limit): number | null => {
    if (categoryId !== null) {
      const general = num(rows[0][field]);
      if (general !== null) return general;
    }
    for (const rules of wider) {
      const found = (categoryId !== null ? rules.find((r) => r.category_id === categoryId)?.[field] : null) ?? rules.find((r) => r.category_id === null)?.[field] ?? null;
      if (found !== null) return found;
    }
    return null;
  };
  const fallback = (categoryId: string | null, field: Limit) => {
    if (everyone) return 'No limit';
    const n = inherited(categoryId, field);
    return n === null ? 'No limit applies' : `${formatNumber(n)} applies`;
  };

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setNotice({ text: describeError(err), ok: false });
    } finally {
      setBusy(null);
    }
  };

  const save = () =>
    run('save', async () => {
      const body = everyone
        ? // Category rows left entirely blank are dropped: the company rule applies.
          rows
            .filter((r, i) => i === 0 || r.max_per_claim || r.max_per_month || r.receipt_required_above || r.max_days_to_submit || r.notes)
            .map((r) => ({
              category_id: r.category_id,
              max_per_claim: num(r.max_per_claim),
              max_per_month: num(r.max_per_month),
              receipt_required_above: num(r.receipt_required_above) ?? 0,
              max_days_to_submit: num(r.max_days_to_submit) === null ? null : Math.round(num(r.max_days_to_submit)!),
              notes: r.notes.trim() || null,
            }))
        : rows.filter((r) => r.max_per_claim || r.max_per_month).map((r) => ({ category_id: r.category_id, max_per_claim: num(r.max_per_claim), max_per_month: num(r.max_per_month) }));
      const query = scope.kind === 'grade' ? `?gradeId=${scope.id}` : scope.kind === 'person' ? `?userId=${scope.id}` : '';
      const next = await api<Policy>(`/api/v1/admin/policy${query}`, { method: 'PUT', body });
      onSaved(next);
      if (everyone) await refresh();
      setNotice({
        ok: true,
        text: everyone
          ? 'Policy saved. Claims submitted from now on are checked against it.'
          : body.length === 0
            ? `${title} has no limits of ${scope.kind === 'grade' ? 'its' : 'their'} own now; the wider ones apply.`
            : `Limits for ${title} saved. Claims submitted from now on are checked against them.`,
      });
    });

  const rename = () =>
    run('rename', async () => {
      await api(`/api/v1/admin/grades/${grade!.id}`, { method: 'PUT', body: { name: name.trim() } });
      onSaved(await api<Policy>('/api/v1/admin/policy'));
    });

  const remove = () =>
    run('remove', async () => {
      await api(`/api/v1/admin/grades/${grade!.id}`, { method: 'DELETE' });
      onRemoved();
    });

  return (
    <>
      {grade ? (
        <SettingsSection title={grade.name} description={`${people(grade.people)} in this grade. You place people in a grade under People.`}>
          <View style={styles.inline}>
            <View style={styles.grow}>
              <Field label="Name" value={name} onChangeText={setName} />
            </View>
            <Button title="Rename" variant="secondary" compact loading={busy === 'rename'} disabled={busy !== null || !name.trim() || name.trim() === grade.name} onPress={rename} />
          </View>
          <View style={styles.inline}>
            <Button
              title={confirmRemove ? 'Confirm: remove the grade and its limits' : 'Remove this grade'}
              variant={confirmRemove ? 'danger' : 'ghost'}
              compact
              loading={busy === 'remove'}
              disabled={busy !== null}
              onPress={() => (confirmRemove ? remove() : setConfirmRemove(true))}
            />
            {confirmRemove ? <Button title="Keep it" variant="secondary" compact onPress={() => setConfirmRemove(false)} /> : null}
          </View>
          {confirmRemove ? (
            <ThemedText type="small" themeColor="textSecondary">
              Its limits go with it. {grade.people > 0 ? `The ${people(grade.people)} in it ${grade.people === 1 ? 'stays' : 'stay'}, in no grade, under everyone's limits.` : 'Nobody is in it.'}
            </ThemedText>
          ) : null}
        </SettingsSection>
      ) : null}

      {rows.map((row, i) => (
        <SettingsSection
          key={row.category_id ?? 'general'}
          title={row.name}
          description={
            everyone
              ? i === 0
                ? 'Applies to every claim unless its category says otherwise.'
                : 'Leave a field blank to fall back to the company rule.'
              : i === 0
                ? scope.kind === 'grade'
                  ? `For any claim by someone in ${title}, unless a category below says otherwise. Blank leaves everyone's limits in place.`
                  : `For any claim by ${title}, unless a category below says otherwise. Blank leaves ${personGradeName ? `the limits of their grade, ${personGradeName},` : "everyone's limits"} in place.`
                : undefined
          }>
          <FieldGroup>
            <Field label="Max per claim" value={row.max_per_claim} onChangeText={(v) => update(i, { max_per_claim: v })} keyboardType="decimal-pad" placeholder={fallback(row.category_id, 'max_per_claim')} />
            <Field label="Max per month" value={row.max_per_month} onChangeText={(v) => update(i, { max_per_month: v })} keyboardType="decimal-pad" placeholder={fallback(row.category_id, 'max_per_month')} />
          </FieldGroup>
          {everyone ? (
            <>
              <FieldGroup>
                <Field label="Receipt required above" value={row.receipt_required_above} onChangeText={(v) => update(i, { receipt_required_above: v })} keyboardType="decimal-pad" placeholder="0" />
                <Field label="Submit within (days)" value={row.max_days_to_submit} onChangeText={(v) => update(i, { max_days_to_submit: v })} keyboardType="number-pad" placeholder="No limit" />
              </FieldGroup>
              <Field label="Note for yourself" value={row.notes} onChangeText={(v) => update(i, { notes: v })} placeholder="e.g. Economy class only" />
            </>
          ) : null}
        </SettingsSection>
      ))}

      <View style={[styles.save, { borderTopColor: theme.border }]}>
        <Presence visible={notice !== null} y={6}>
          <ThemedText type="small" style={{ color: notice?.ok ? theme.success : theme.danger }}>
            {notice?.text}
          </ThemedText>
        </Presence>
        <Button title={everyone ? 'Save policy' : `Save limits for ${title}`} loading={busy === 'save'} disabled={busy !== null} onPress={save} />
      </View>
    </>
  );
}

function toRow(categoryId: string | null, name: string, rule?: PolicyRule): Row {
  return {
    category_id: categoryId,
    name,
    max_per_claim: str(rule?.max_per_claim),
    max_per_month: str(rule?.max_per_month),
    receipt_required_above: rule ? str(rule.receipt_required_above) : '',
    max_days_to_submit: str(rule?.max_days_to_submit),
    notes: rule?.notes ?? '',
  };
}

const styles = StyleSheet.create({
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  inline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-end', gap: Spacing.two },
  grow: { flexGrow: 1, flexShrink: 1, flexBasis: 220 },
  save: { marginHorizontal: Spacing.three, paddingTop: Spacing.four, borderTopWidth: 1, gap: Spacing.three, alignItems: 'flex-start' },
});
