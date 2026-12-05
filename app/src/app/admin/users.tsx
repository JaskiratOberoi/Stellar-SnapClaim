import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { StyleSheet, Switch, View } from 'react-native';

import { AllowanceCalendar, useAllowanceMonth } from '@/components/allowance-days';
import { Button } from '@/components/button';
import { Chip } from '@/components/chip';
import { Field, FieldGroup } from '@/components/field';
import { OrderList } from '@/components/order-list';
import { Card, EmptyNote, ErrorNote, Loading, Screen, SectionTitle } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Spacing, Tones, type ToneName } from '@/constants/theme';
import { useRequest } from '@/hooks/use-request';
import { useSession } from '@/hooks/use-session';
import { useTheme } from '@/hooks/use-theme';
import { Presence } from '@/motion/presence';
import { Tap } from '@/motion/tap';
import { api, describeError } from '@/services/api';
import { approversPhrase, formatDate, formatDateTime, formatMoney, parseIsoDate, todayIso, toIso } from '@/services/format';
import type { Grade, Role, User } from '@/services/types';

const ROLES: { value: Role; label: string; tone: ToneName }[] = [
  { value: 'employee', label: 'Employee', tone: 'sage' },
  { value: 'approver', label: 'Approver', tone: 'green' },
  { value: 'admin', label: 'Admin', tone: 'indigo' },
  { value: 'super_admin', label: 'Super admin', tone: 'plum' },
];
const roleOf = (role: Role) => ROLES.find((r) => r.value === role) ?? ROLES[0];
const SENIOR: Role[] = ['admin', 'super_admin'];

/** approver_ids: who approves this person's claims, in the order they do it. */
type Form = {
  email: string;
  full_name: string;
  role: Role;
  approver_ids: string[];
  employee_code: string;
  department: string;
  password: string;
  is_active: boolean;
  /** Their claims need no approval. Only a super admin sees or sets this. */
  auto_approve: boolean;
  /** The grade they are placed in; empty for none. */
  grade_id: string;
  /** The daily allowance as typed (empty for none): a day at home, a day offsite; whether Sundays are paid, and the first day it applies to. */
  daily_allowance: string;
  daily_allowance_offsite: string;
  da_sundays: boolean;
  da_from: string;
};
const MOST_APPROVERS = 5;
/** A temporary password that reads aloud cleanly: no 0/O or 1/l. It is meant to be changed on first sign-in. */
function temporaryPassword(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const pick = new Uint32Array(10);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(pick);
  else for (let i = 0; i < pick.length; i++) pick[i] = Math.floor(Math.random() * 2 ** 32);
  return Array.from(pick, (n) => alphabet[n % alphabet.length]).join('');
}

/** A date as people here type it: DD/MM/YYYY. */
const dmy = (iso: string) => iso.split('-').reverse().join('/');

const blank = (): Form => ({ email: '', full_name: '', role: 'employee', approver_ids: [], employee_code: '', department: '', password: '', is_active: true, auto_approve: false, grade_id: '', daily_allowance: '', daily_allowance_offsite: '', da_sundays: false, da_from: dmy(todayIso()) });

export default function UsersScreen() {
  const theme = useTheme();
  const { user: me, company, can } = useSession();
  // Admins onboard employees and approvers; only a super admin hands out or touches the senior roles.
  const seniorRoles = can('users.admins');
  const roles = seniorRoles ? ROLES : ROLES.filter((r) => !SENIOR.includes(r.value));
  const mayEdit = (u: User) => seniorRoles || !SENIOR.includes(u.role);
  const { data, error, loading, reload } = useRequest(() => api<{ items: User[] }>('/api/v1/users?includeInactive=true'), []);
  // The grades people can be placed in. The super admin names them, and sets their limits, under Spending policy.
  const grades = useRequest(() => api<{ items: Grade[] }>('/api/v1/admin/grades'), []).data?.items ?? [];
  const [editing, setEditing] = useState<User | 'new' | null>(null);
  const [form, setForm] = useState<Form>(blank);
  // Once someone types a start date for the allowance, changing the amount or the Sunday rule no longer moves it to today.
  const [fromTyped, setFromTyped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);

  // Anyone waiting on a new password comes first.
  const users = [...(data?.items ?? [])].sort((a, b) => Number(!!b.reset_requested_at) - Number(!!a.reset_requested_at));
  const approvers = users.filter((u) => u.role !== 'employee' && u.is_active);

  const open = (u: User | 'new') => {
    setEditing(u);
    setNotice(null);
    setReveal(false);
    setFromTyped(false);
    setForm(
      u === 'new'
        ? blank()
        : {
            email: u.email,
            full_name: u.full_name,
            role: u.role,
            approver_ids: (u.approvers ?? []).map((a) => a.id),
            employee_code: u.employee_code ?? '',
            department: u.department ?? '',
            password: '',
            is_active: u.is_active,
            auto_approve: u.auto_approve ?? false,
            grade_id: u.grade_id ?? '',
            daily_allowance: u.daily_allowance ? String(u.daily_allowance) : '',
            daily_allowance_offsite: u.daily_allowance_offsite ? String(u.daily_allowance_offsite) : '',
            da_sundays: u.da_sundays ?? false,
            da_from: dmy(u.da_from ?? todayIso()),
          },
    );
  };

  // The order of approvers: add a person at the end, take one out, or drag the list into a new order.
  const addApprover = (id: string) => setForm((f) => (f.approver_ids.includes(id) || f.approver_ids.length >= MOST_APPROVERS ? f : { ...f, approver_ids: [...f.approver_ids, id] }));
  const removeApprover = (id: string) => setForm((f) => ({ ...f, approver_ids: f.approver_ids.filter((x) => x !== id) }));
  const chain = form.approver_ids.map((id) => ({ id, label: users.find((u) => u.id === id)?.full_name ?? 'Someone' }));
  const chainNames = chain.map((c) => c.label);

  // The daily allowance. A change of amount or of the Sunday rule applies from today, unless a start date has been typed.
  const amountOf = (text: string) => Number(text.replace(/,/g, '')) || 0;
  const amountBad = (text: string) => text.trim() !== '' && !/^\d+(\.\d{1,2})?$/.test(text.replace(/,/g, '').trim());
  const allowance = amountOf(form.daily_allowance);
  const offsite = amountOf(form.daily_allowance_offsite);
  const allowanceBad = amountBad(form.daily_allowance) || amountBad(form.daily_allowance_offsite);
  const fromDate = parseIsoDate(form.da_from);
  const fromBad = (allowance > 0 || offsite > 0) && !fromDate;
  const symbol = company?.currency === 'INR' || !company ? '₹' : `${company.currency} `;
  const setAllowance = (changes: Partial<Form>) => setForm((f) => ({ ...f, ...changes, da_from: fromTyped ? f.da_from : dmy(todayIso()) }));

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const body = {
        ...form,
        manager_id: form.approver_ids[0] ?? null,
        employee_code: form.employee_code || null,
        department: form.department || null,
        password: form.password || null,
        // Only a super admin may say whose claims need no approval; anyone else leaves it as it is.
        auto_approve: seniorRoles ? form.auto_approve : undefined,
        // No grade is said with the empty id; leaving the field out would leave the grade as it is.
        grade_id: form.grade_id || '00000000-0000-0000-0000-000000000000',
        daily_allowance: allowance,
        daily_allowance_offsite: offsite,
        da_from: (allowance > 0 || offsite > 0) && fromDate ? toIso(fromDate) : null,
      };
      if (editing === 'new') await api('/api/v1/admin/users', { body });
      else if (editing) {
        await api(`/api/v1/admin/users/${editing.id}`, { method: 'PUT', body });
        if (form.password) await api(`/api/v1/admin/users/${editing.id}/reset-password`, { body: { new_password: form.password } });
      }
      setEditing(null);
      reload();
    } catch (err) {
      setNotice(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      scroll
      title="People"
      subtitle={
        seniorRoles
          ? "Who files and who approves. A person's claims pass through their approvers in the order set here; the super admin can step in at any level."
          : 'Onboard employees and approvers and set who approves their claims, and in what order. Admins and super admins are looked after by the super admin.'
      }
      back
      action={<Button title="Add person" compact icon={{ ios: 'plus', android: 'add', web: 'add' }} onPress={() => open('new')} />}>
      <>
        {error ? <ErrorNote message={error} onRetry={reload} /> : null}
        <Presence visible={editing !== null} y={10}>
          {editing ? (
            <>
              <SectionTitle>{editing === 'new' ? 'New person' : `Edit ${editing.full_name}`}</SectionTitle>
              <Card style={styles.form}>
                <FieldGroup>
                  <Field label="Full name" value={form.full_name} onChangeText={(v) => setForm({ ...form, full_name: v })} />
                  <Field label="Work email" value={form.email} onChangeText={(v) => setForm({ ...form, email: v })} autoCapitalize="none" keyboardType="email-address" />
                </FieldGroup>
                <FieldGroup>
                  <Field label="Employee code" value={form.employee_code} onChangeText={(v) => setForm({ ...form, employee_code: v })} placeholder="EMP01" />
                  <Field label="Department" value={form.department} onChangeText={(v) => setForm({ ...form, department: v })} placeholder="Sales" />
                </FieldGroup>
                <ThemedText type="label" themeColor="textMuted">
                  Role
                </ThemedText>
                <View style={styles.chips}>
                  {roles.map((r) => (
                    <Chip key={r.value} label={r.label} tone={r.tone} selected={form.role === r.value} onPress={() => setForm({ ...form, role: r.value })} />
                  ))}
                </View>
                {grades.length > 0 ? (
                  <>
                    <ThemedText type="label" themeColor="textMuted">
                      Grade
                    </ThemedText>
                    <View style={styles.chips}>
                      <Chip label="No grade" selected={form.grade_id === ''} onPress={() => setForm({ ...form, grade_id: '' })} />
                      {grades.map((g) => (
                        <Chip key={g.id} label={g.name} tone="indigo" selected={form.grade_id === g.id} onPress={() => setForm({ ...form, grade_id: g.id })} />
                      ))}
                    </View>
                    <ThemedText type="small" themeColor="textSecondary">
                      {seniorRoles ? 'A grade can have spending limits of its own. You name grades and set their limits under Spending policy.' : 'The grade decides which spending limits apply to them. The super admin names the grades.'}
                    </ThemedText>
                  </>
                ) : null}
                <ThemedText type="label" themeColor="textMuted">
                  {form.auto_approve ? 'Approval' : 'Approvers, in order'}
                </ThemedText>
                {seniorRoles ? (
                  <View style={styles.switchRow}>
                    <ThemedText>Approve their claims automatically</ThemedText>
                    <Switch value={form.auto_approve} onValueChange={(v) => setForm((f) => ({ ...f, auto_approve: v }))} trackColor={{ true: theme.accent }} />
                  </View>
                ) : null}
                {form.auto_approve ? null : chain.length > 0 ? <OrderList items={chain} onReorder={(ids) => setForm((f) => ({ ...f, approver_ids: ids }))} onRemove={removeApprover} /> : null}
                {!form.auto_approve && chain.length < MOST_APPROVERS ? (
                  <View style={styles.chips}>
                    {approvers
                      .filter((a) => (editing === 'new' || a.id !== editing.id) && !form.approver_ids.includes(a.id))
                      .map((a) => (
                        <Chip key={a.id} label={a.full_name} icon={{ ios: 'plus', android: 'add', web: 'add' }} onPress={() => addApprover(a.id)} />
                      ))}
                  </View>
                ) : null}
                <ThemedText type="small" themeColor="textSecondary">
                  {form.auto_approve
                    ? `Their claims are approved the moment they are submitted, and nobody is asked. The policy check still applies, and a claim above a spending limit still waits for the super admin${editing !== 'new' && !editing.auto_approve ? '; saving also approves any claim of theirs that is waiting now' : ''}.`
                    : chainNames.length === 0
                    ? 'Nobody yet. Tap a person to add them as an approver.'
                    : chainNames.length === 1
                      ? `${chainNames[0]} approves their claims. Tap someone else to add a second level.`
                      : `Drag by the grip to change the order. A claim is approved once ${chainNames.length === 2 ? 'both' : `all ${chainNames.length}`} have approved it, top to bottom.`}
                </ThemedText>

                <ThemedText type="label" themeColor="textMuted">
                  Daily allowance
                </ThemedText>
                <FieldGroup>
                  <Field
                    label="HQ or home region, per day"
                    prefix={symbol}
                    value={form.daily_allowance}
                    onChangeText={(v) => setAllowance({ daily_allowance: v })}
                    placeholder="None"
                    keyboardType="decimal-pad"
                    error={amountBad(form.daily_allowance) ? 'Use a number, like 300' : null}
                  />
                  <Field
                    label="Offsite or external visit, per day"
                    prefix={symbol}
                    value={form.daily_allowance_offsite}
                    onChangeText={(v) => setForm((f) => ({ ...f, daily_allowance_offsite: v }))}
                    placeholder="None"
                    keyboardType="decimal-pad"
                    error={amountBad(form.daily_allowance_offsite) ? 'Use a number, like 600' : null}
                  />
                </FieldGroup>
                <FieldGroup>
                  {allowance > 0 || offsite > 0 ? (
                    <Field
                      label="Starts on"
                      value={form.da_from}
                      onChangeText={(v) => {
                        setFromTyped(true);
                        setForm((f) => ({ ...f, da_from: v }));
                      }}
                      placeholder="DD/MM/YYYY"
                      keyboardType="numbers-and-punctuation"
                      error={fromBad ? 'Use DD/MM/YYYY' : null}
                    />
                  ) : null}
                </FieldGroup>
                {allowance > 0 ? (
                  <View style={styles.switchRow}>
                    <ThemedText>Paid on Sundays too</ThemedText>
                    <Switch value={form.da_sundays} onValueChange={(v) => setAllowance({ da_sundays: v })} trackColor={{ true: theme.accent }} />
                  </View>
                ) : null}
                <ThemedText type="small" themeColor="textSecondary">
                  {[
                    allowance > 0 && fromDate
                      ? `${formatMoney(allowance, company?.currency)} goes on their sheet every day${form.da_sundays ? '' : ' except Sundays'}, already approved, from ${formatDate(toIso(fromDate))}. Days already on the sheet keep the amount they have.`
                      : null,
                    offsite > 0
                      ? `They mark the days they were offsite; once their approvers approve, such a day is paid ${formatMoney(offsite, company?.currency)}${allowance > 0 ? ' instead' : ''}${form.da_sundays || allowance === 0 ? '' : ', even on a Sunday'}.`
                      : null,
                    allowance === 0 && offsite === 0 ? 'Leave both empty for none. The home amount goes on their sheet every day, already approved; the offsite amount is for days they mark as offsite and their approvers approve.' : null,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                </ThemedText>
                {editing !== 'new' && (editing.daily_allowance || editing.daily_allowance_offsite) ? <PersonAllowance userId={editing.id} firstName={editing.full_name.split(' ')[0]} currency={company?.currency} /> : null}
                {editing !== 'new' && editing.reset_requested_at ? (
                  <View style={[styles.asked, { backgroundColor: theme.warningSoft }]}>
                    <SymbolView name={{ ios: 'key.fill', android: 'key', web: 'key' }} size={18} tintColor={theme.warning} />
                    <ThemedText type="small" style={[styles.askedText, { color: theme.warning }]}>
                      {editing.full_name.split(' ')[0]} asked for a new password on {formatDateTime(editing.reset_requested_at)}. Set a temporary one below, save, and pass it on. They can change it under Settings.
                    </ThemedText>
                  </View>
                ) : null}
                <Field
                  label={editing === 'new' ? 'Password' : 'Reset password'}
                  value={form.password}
                  onChangeText={(v) => setForm({ ...form, password: v })}
                  secureTextEntry={!reveal}
                  autoCapitalize="none"
                  autoCorrect={false}
                  hint={reveal && form.password ? 'Copy it now; it is not shown again after you save' : editing === 'new' ? 'At least 8 characters; share it with them' : 'Leave blank to keep the current password'}
                  trailing={
                    <Tap
                      accessibilityRole="button"
                      accessibilityLabel="Generate a temporary password"
                      hitSlop={8}
                      scale={0.95}
                      onPress={() => {
                        setForm({ ...form, password: temporaryPassword() });
                        setReveal(true);
                      }}
                      style={styles.generate}>
                      <ThemedText type="smallSemi" style={{ color: theme.accentStrong }}>
                        Generate
                      </ThemedText>
                    </Tap>
                  }
                />
                {editing !== 'new' && editing.id !== me?.id ? (
                  <View style={styles.switchRow}>
                    <ThemedText>Active</ThemedText>
                    <Switch value={form.is_active} onValueChange={(v) => setForm({ ...form, is_active: v })} trackColor={{ true: theme.accent }} />
                  </View>
                ) : null}
                {notice ? (
                  <ThemedText type="small" style={{ color: theme.danger }}>
                    {notice}
                  </ThemedText>
                ) : null}
                <View style={styles.actions}>
                  <Button title="Cancel" variant="secondary" compact onPress={() => setEditing(null)} />
                  <Button title="Save" compact loading={busy} onPress={save} disabled={!form.full_name.trim() || !form.email.includes('@') || (editing === 'new' && form.password.length < 8) || allowanceBad || fromBad} />
                </View>
              </Card>
            </>
          ) : null}
        </Presence>

        <SectionTitle>Everyone</SectionTitle>
        {loading && users.length === 0 ? <Loading /> : null}
        {users.length === 0 && !loading ? <EmptyNote>No people yet.</EmptyNote> : null}
        {users.length > 0 ? (
          <Card style={styles.list}>
            {users.map((u, i) => {
              const role = roleOf(u.role);
              const t = Tones[role.tone];
              const editable = mayEdit(u);
              return (
                <Tap
                  key={u.id}
                  accessibilityRole="button"
                  disabled={!editable}
                  onPress={() => open(u)}
                  scale={editable ? 0.99 : 1}
                  style={({ pressed }) => [
                    styles.row,
                    { backgroundColor: pressed ? theme.backgroundElement : 'transparent', borderBottomColor: theme.border, borderBottomWidth: i === users.length - 1 ? 0 : StyleSheet.hairlineWidth, opacity: u.is_active ? 1 : 0.5 },
                  ]}>
                  <View style={[styles.avatar, { backgroundColor: t.soft }]}>
                    <ThemedText type="serifSmall" style={{ color: t.ink }}>
                      {initials(u.full_name)}
                    </ThemedText>
                  </View>
                  <View style={styles.rowText}>
                    <ThemedText type="medium" numberOfLines={1}>
                      {u.full_name}
                      {u.id === me?.id ? ' (you)' : ''}
                    </ThemedText>
                    <ThemedText type="small" themeColor="textMuted" numberOfLines={1}>
                      {[u.employee_code, u.department, u.email].filter(Boolean).join(' · ')}
                    </ThemedText>
                    <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
                      {u.grade_name ? `${u.grade_name} · ` : ''}
                      {u.auto_approve ? 'Claims are approved automatically' : approversPhrase(u) ? `Claims go to ${approversPhrase(u)}` : 'No approver set'}
                      {u.daily_allowance || u.daily_allowance_offsite
                        ? ` · Allowance ${[u.daily_allowance ? `${formatMoney(u.daily_allowance, company?.currency)} home` : null, u.daily_allowance_offsite ? `${formatMoney(u.daily_allowance_offsite, company?.currency)} offsite` : null].filter(Boolean).join(', ')}`
                        : ''}
                      {u.is_active ? '' : ' · Inactive'}
                      {editable ? '' : ' · Super admin only'}
                    </ThemedText>
                    {u.reset_requested_at ? (
                      <View style={styles.askedRow}>
                        <SymbolView name={{ ios: 'key.fill', android: 'key', web: 'key' }} size={13} tintColor={theme.warning} />
                        <ThemedText type="caption" style={{ color: theme.warning, fontWeight: 600 }} numberOfLines={1}>
                          Asked for a new password · {formatDateTime(u.reset_requested_at)}
                        </ThemedText>
                      </View>
                    ) : null}
                  </View>
                  <View style={[styles.rolePill, { backgroundColor: t.soft }]}>
                    <ThemedText type="caption" style={{ color: t.ink, fontWeight: 600 }}>
                      {role.label}
                    </ThemedText>
                  </View>
                </Tap>
              );
            })}
          </Card>
        ) : null}
      </>
    </Screen>
  );
}

/** One person's allowance calendar, as an administrator works it: set a day to offsite or back, un-approve it or approve it again. */
function PersonAllowance({ userId, firstName, currency }: { userId: string; firstName: string; currency?: string }) {
  const theme = useTheme();
  const month = useAllowanceMonth(userId);
  return (
    <View style={[styles.calendar, { backgroundColor: theme.backgroundElement }]}>
      <AllowanceCalendar month={month} firstName={firstName} currency={currency} />
    </View>
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');
}

const styles = StyleSheet.create({
  form: { gap: Spacing.three },
  calendar: { padding: Spacing.three, borderRadius: 16 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  actions: { flexDirection: 'row', gap: Spacing.two, justifyContent: 'flex-end', paddingTop: Spacing.two },
  list: { padding: 0, gap: 0, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, paddingHorizontal: Spacing.three, paddingVertical: Spacing.two + Spacing.half },
  avatar: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  rowText: { flex: 1, gap: 2 },
  asked: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.two, padding: Spacing.two + Spacing.half, borderRadius: 12 },
  askedText: { flex: 1, fontWeight: 600, lineHeight: 20 },
  askedRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one, paddingTop: 2 },
  generate: { paddingHorizontal: Spacing.two, paddingVertical: Spacing.one },
  rolePill: { paddingHorizontal: Spacing.two + Spacing.half, paddingVertical: Spacing.one, borderRadius: 999 },
});
