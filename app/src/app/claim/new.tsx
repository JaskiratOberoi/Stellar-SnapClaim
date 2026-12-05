import { Image } from 'expo-image';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';

import { Button } from '@/components/button';
import { Chip } from '@/components/chip';
import { Field, FieldGroup } from '@/components/field';
import { FlagList } from '@/components/flag-list';
import { Card, Loading, Screen, SectionTitle } from '@/components/screen';
import { StepsStrip } from '@/components/steps-strip';
import { ThemedText } from '@/components/themed-text';
import { categoryIcon } from '@/constants/status';
import { CategoryTone, PhoneWidth, Radius, Spacing } from '@/constants/theme';
import { useGuide } from '@/guide/guide';
import { useSession } from '@/hooks/use-session';
import { useTheme } from '@/hooks/use-theme';
import { Presence } from '@/motion/presence';
import { Reveal } from '@/motion/reveal';
import { Sheet } from '@/motion/sheet';
import { Tap } from '@/motion/tap';
import { ApiError, api, describeError, receiptImageUrl } from '@/services/api';
import { formatMoney, parseIsoDate, todayIso, toIso } from '@/services/format';
import { canSnap, pickFile, pickFromLibrary, snapWithCamera, uploadReceipt } from '@/services/receipts';
import type { ClaimDetail, ClaimInput, Colleague, Extraction, PolicyFlag, Receipt } from '@/services/types';

type Line = { key: number; description: string; quantity: string; amount: string };

let lineKey = 0;
const newLine = (description = '', quantity = '', amount = ''): Line => ({ key: ++lineKey, description, quantity, amount });
/** "Mr Rao, Ms Iyer" as two names. */
const namesIn = (text: string) => text.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);

export default function NewClaimScreen() {
  const theme = useTheme();
  const wide = useWindowDimensions().width >= PhoneWidth;
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { categories, company, extractionEnabled } = useSession();
  const guide = useGuide();
  const editing = typeof id === 'string' && id.length > 0;
  // The first few claims get the steps spelled out; sending one, or closing the strip, ends that.
  const showSteps = !editing && guide.ready && !guide.seen('newclaim');

  const [loadingExisting, setLoadingExisting] = useState(editing);
  // An approver editing someone's submitted claim saves it in place; only the claimant submits.
  const [canSubmit, setCanSubmit] = useState(!editing);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [uploading, setUploading] = useState(false);
  // The camera is for phones; on a computer the form says where to find it.
  const [snaps] = useState(canSnap);
  const site = Platform.OS === 'web' && typeof window !== 'undefined' ? window.location.host : '';
  const [extraction, setExtraction] = useState<Extraction | null>(null);
  const [title, setTitle] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [vendor, setVendor] = useState('');
  const [spentOn, setSpentOn] = useState(todayIso());
  const [amount, setAmount] = useState('');
  const [tax, setTax] = useState('');
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  // A meal only: whether it was shared, and with whom. A team meal names colleagues; a client meal gives a head count, names, or both.
  const [mealKind, setMealKind] = useState<'team' | 'client' | null>(null);
  const [team, setTeam] = useState<{ id: string; name: string }[]>([]);
  const [otherNames, setOtherNames] = useState('');
  const [clientPax, setClientPax] = useState('');
  const [clientNames, setClientNames] = useState('');
  const [colleagues, setColleagues] = useState<Colleague[] | null>(null);
  // Whose claim it is, when editing: they are not their own company at the meal.
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [flags, setFlags] = useState<PolicyFlag[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<'draft' | 'submit' | null>(null);
  // Bumped when a receipt fills the form, so the filled fields light up one after another.
  const [filled, setFilled] = useState(0);

  // Edit mode: load the claim once.
  useEffect(() => {
    if (!editing) return;
    let cancelled = false;
    api<ClaimDetail>(`/api/v1/claims/${id}`)
      .then((d) => {
        if (cancelled) return;
        setTitle(d.claim.title);
        setCategoryId(d.claim.category?.id ?? null);
        setVendor(d.claim.vendor ?? '');
        setSpentOn(d.claim.spent_on);
        setAmount(String(d.claim.amount));
        setTax(d.claim.tax_amount ? String(d.claim.tax_amount) : '');
        setNotes(d.claim.notes ?? '');
        setLines(d.lines.map((l) => newLine(l.description, l.quantity === null ? '' : String(l.quantity), String(l.amount))));
        setReceipts(d.receipts);
        setCanSubmit(d.permissions.can_submit);
        setOwnerId(d.claim.employee.id);
        const meal = d.claim.meal;
        if (meal) {
          const typed = meal.people.filter((p) => !p.id).map((p) => p.name).join(', ');
          setMealKind(meal.kind);
          if (meal.kind === 'team') {
            setTeam(meal.people.flatMap((p) => (p.id ? [{ id: p.id, name: p.name }] : [])));
            setOtherNames(typed);
          } else {
            setClientPax(meal.pax ? String(meal.pax) : '');
            setClientNames(typed);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) setError(describeError(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingExisting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [editing, id]);

  // The people to pick from load the first time the claim is a meal.
  const isMeal = categories.find((c) => c.id === categoryId)?.code === 'meals';
  const needColleagues = isMeal && colleagues === null;
  useEffect(() => {
    if (!needColleagues) return;
    let cancelled = false;
    api<{ items: Colleague[] }>('/api/v1/colleagues')
      .then((r) => {
        if (!cancelled) setColleagues(r.items);
      })
      .catch(() => {
        // Without the list, names can still be typed.
        if (!cancelled) setColleagues([]);
      });
    return () => {
      cancelled = true;
    };
  }, [needColleagues]);
  // Everyone who can be picked: the company, less the claimant, plus anyone already on the claim who is not in that list.
  const listed = (colleagues ?? []).filter((c) => c.id !== ownerId).map((c) => ({ id: c.id, name: c.full_name }));
  const pickable = [...listed, ...team.filter((t) => !listed.some((c) => c.id === t.id))];
  const mealTone = CategoryTone.meals ?? 'orange';

  const parsedAmount = Number(amount.replace(/[^\d.]/g, '')) || 0;
  const parsedTax = Number(tax.replace(/[^\d.]/g, '')) || 0;
  const spentDate = parseIsoDate(spentOn);
  const dateError = spentOn && !spentDate ? 'Use DD/MM/YYYY' : null;

  // Live policy check, debounced.
  const checkTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (checkTimer.current) clearTimeout(checkTimer.current);
    checkTimer.current = setTimeout(() => {
      if (parsedAmount <= 0 || !spentDate) {
        setFlags([]);
        return;
      }
      api<{ flags: PolicyFlag[] }>('/api/v1/policy/check', {
        body: { claim_id: editing ? id : null, category_id: categoryId, amount: parsedAmount, spent_on: toIso(spentDate), has_receipt: receipts.length > 0, vendor: vendor || null },
      })
        .then((r) => setFlags(r.flags))
        .catch(() => undefined);
    }, 400);
    return () => {
      if (checkTimer.current) clearTimeout(checkTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsedAmount, categoryId, spentOn, vendor, receipts.length]);

  const applyExtraction = (receipt: Receipt) => {
    const x = receipt.extraction;
    if (!x || !x.is_receipt) return;
    setExtraction(x);
    if (!vendor && x.vendor) setVendor(x.vendor);
    if (!title && x.vendor) setTitle(x.vendor);
    if (x.spent_on && parseIsoDate(x.spent_on)) setSpentOn(x.spent_on);
    if (!amount && x.total !== null) setAmount(String(x.total));
    if (!tax && x.tax !== null && x.tax > 0) setTax(String(x.tax));
    if (!categoryId && x.category) {
      const match = categories.find((c) => c.code === x.category);
      if (match) setCategoryId(match.id);
    }
    if (lines.length === 0 && x.lines.length > 0 && x.lines.length <= 25) {
      setLines(x.lines.map((l) => newLine(l.description, l.quantity === null ? '' : String(l.quantity), l.amount === null ? '' : String(l.amount))));
    }
    setFilled((n) => n + 1);
  };

  const addReceipt = async (pick: () => Promise<{ base64: string; contentType: string } | null>) => {
    setError(null);
    try {
      const picked = await pick();
      if (!picked) return;
      setUploading(true);
      const receipt = await uploadReceipt(picked);
      setReceipts((prev) => [...prev, receipt]);
      applyExtraction(receipt);
      if (receipt.extraction_status === 'done' && receipt.extraction && !receipt.extraction.is_receipt) setError('That image does not look like a receipt. Keep it anyway or remove it.');
      if (receipt.extraction_status === 'failed') setError(`Receipt saved, but it could not be read automatically (${receipt.extraction_error}). Fill in the details by hand.`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setUploading(false);
    }
  };

  const removeReceipt = async (receipt: Receipt) => {
    setReceipts((prev) => prev.filter((r) => r.id !== receipt.id));
    if (!editing) api(`/api/v1/receipts/${receipt.id}`, { method: 'DELETE' }).catch(() => undefined);
  };

  const save = async (submit: boolean) => {
    setError(null);
    if (!title.trim()) return setError('Give the claim a title');
    if (parsedAmount <= 0) return setError('Enter the amount');
    if (!spentDate) return setError('Enter the date as DD/MM/YYYY');
    const meal = isMeal ? mealKind : null;
    const others = namesIn(otherNames);
    const clients = namesIn(clientNames);
    const pax = Math.floor(Number(clientPax.replace(/[^\d]/g, ''))) || 0;
    if (meal === 'team' && team.length + others.length === 0) return setError('A team meal needs at least one other employee who was there. Pick them, or type their name.');
    if (meal === 'client' && pax === 0 && clients.length === 0) return setError('A client meal needs the number of client guests, or their names.');
    const input: ClaimInput = {
      title: title.trim(),
      category_id: categoryId,
      vendor: vendor.trim() || null,
      spent_on: toIso(spentDate),
      currency: extraction?.currency ?? company?.currency ?? null,
      amount: parsedAmount,
      tax_amount: parsedTax,
      notes: notes.trim() || null,
      lines: lines
        .filter((l) => l.description.trim())
        .map((l) => ({ description: l.description.trim(), quantity: l.quantity ? Number(l.quantity) : null, unit_price: null, amount: Number(l.amount) || 0 })),
      receipt_ids: receipts.map((r) => r.id),
      submit,
      meal_kind: meal,
      meal_people: meal === 'team' ? [...team.map((t) => ({ id: t.id })), ...others.map((name) => ({ name }))] : meal === 'client' ? clients.map((name) => ({ name })) : [],
      meal_pax: meal === 'client' && pax > 0 ? pax : null,
    };
    setSaving(submit ? 'submit' : 'draft');
    try {
      const detail = editing
        ? await api<ClaimDetail>(`/api/v1/claims/${id}`, { method: 'PUT', body: input })
        : await api<ClaimDetail>('/api/v1/claims/', { body: input });
      if (submit) guide.markSeen('newclaim');
      router.replace({ pathname: '/claim/[id]', params: { id: detail.claim.id, sent: submit ? '1' : undefined } });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'policy_blocked') {
        const details = err.details as { flags?: PolicyFlag[] } | undefined;
        if (details?.flags) setFlags(details.flags);
      }
      setError(describeError(err));
    } finally {
      setSaving(null);
    }
  };

  const blocked = flags.some((f) => f.severity === 'block');
  const currency = extraction?.currency ?? company?.currency ?? 'INR';
  const updateLine = (key: number, patch: Partial<Line>) => setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  return (
    <Sheet>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
        <Screen title={editing ? 'Edit claim' : 'New claim'} subtitle={extractionEnabled ? 'Snap the bill, check the details, submit' : 'Attach the bill and fill in the details'} back scroll>
          <>
            {loadingExisting ? <Loading /> : null}
            {showSteps ? (
              <StepsStrip
                steps={[
                  { label: 'Attach the bill', done: receipts.length > 0 },
                  { label: 'Check the details', done: title.trim().length > 0 && parsedAmount > 0 && spentDate !== null },
                  { label: 'Send it', done: false },
                ]}
                onDismiss={() => guide.markSeen('newclaim')}
              />
            ) : null}

            <SectionTitle>Receipt</SectionTitle>
            <View style={styles.receiptRow}>
              {receipts.map((r) => (
                <Reveal key={r.id} y={8}>
                  <View style={[styles.thumb, { backgroundColor: theme.backgroundElement }]}>
                    <Tap accessibilityRole="button" accessibilityLabel="View receipt" scale={0.95} onPress={() => router.push({ pathname: '/receipt/[id]', params: { id: r.id } })} outerStyle={styles.flex} style={styles.flex}>
                      {r.content_type === 'application/pdf' ? (
                        <View style={styles.pdf}>
                          <SymbolView name={{ ios: 'doc.richtext', android: 'picture_as_pdf', web: 'picture_as_pdf' }} size={32} tintColor={theme.textSecondary} />
                          <ThemedText type="small" themeColor="textSecondary">
                            PDF
                          </ThemedText>
                        </View>
                      ) : (
                        <Image source={{ uri: receiptImageUrl(r.id) }} style={styles.flex} contentFit="cover" transition={200} />
                      )}
                    </Tap>
                    <Tap
                      accessibilityRole="button"
                      accessibilityLabel="Remove receipt"
                      hitSlop={8}
                      scale={0.8}
                      onPress={() => removeReceipt(r)}
                      outerStyle={styles.removeOuter}
                      style={[styles.remove, { backgroundColor: theme.background, shadowColor: theme.shadow }]}>
                      <SymbolView name={{ ios: 'xmark', android: 'close', web: 'close' }} size={14} tintColor={theme.text} />
                    </Tap>
                  </View>
                </Reveal>
              ))}
              {uploading ? (
                <Reveal y={8}>
                  <View style={[styles.thumb, styles.pdf, { backgroundColor: theme.backgroundElement }]}>
                    <ActivityIndicator color={theme.accent} />
                    <ThemedText type="small" themeColor="textSecondary">
                      {extractionEnabled ? 'Reading…' : 'Uploading…'}
                    </ThemedText>
                  </View>
                </Reveal>
              ) : null}
            </View>
            <View style={styles.pickers}>
              {snaps ? <Button title="Snap" icon={{ ios: 'camera.fill', android: 'photo_camera', web: 'photo_camera' }} compact disabled={uploading} onPress={() => addReceipt(snapWithCamera)} /> : null}
              <Button title="Photo" variant={snaps ? 'secondary' : 'primary'} icon={{ ios: 'photo.on.rectangle', android: 'photo_library', web: 'photo_library' }} compact disabled={uploading} onPress={() => addReceipt(pickFromLibrary)} />
              <Button title="File / PDF" variant="secondary" icon={{ ios: 'paperclip', android: 'attach_file', web: 'attach_file' }} compact disabled={uploading} onPress={() => addReceipt(pickFile)} />
            </View>
            {snaps ? null : (
              <View style={styles.phoneNote}>
                <SymbolView name={{ ios: 'iphone', android: 'smartphone', web: 'smartphone' }} size={18} tintColor={theme.textSecondary} />
                <ThemedText type="small" themeColor="textSecondary" style={styles.phoneNoteText}>
                  To snap a bill with the camera, use SnapClaim on your phone: open {site || 'this site'} in the browser on your phone, sign in, and add it to your home screen. The Snap button is on this screen there. On a computer, attach a photo or file of the bill.
                </ThemedText>
              </View>
            )}
            <Presence visible={extraction !== null} y={8}>
              <Card style={[styles.extractionNote, { backgroundColor: theme.accentSoft, borderColor: theme.accentSoft }]}>
                <ThemedText type="smallSemi" style={{ color: theme.accentStrong }}>
                  Read from the receipt ({extraction?.confidence} confidence). Check every field before submitting.
                </ThemedText>
                {extraction?.notes ? (
                  <ThemedText type="small" style={{ color: theme.accentStrong }}>
                    {extraction.notes}
                  </ThemedText>
                ) : null}
              </Card>
            </Presence>

            <SectionTitle>Details</SectionTitle>
            <View style={styles.form}>
              <Field label="Title" value={title} onChangeText={setTitle} placeholder="e.g. Client lunch, Delhi" flashKey={filled} flashDelay={0} />
              <View style={styles.chipsWrap}>
                <ThemedText type="label" themeColor="textSecondary">
                  Category
                </ThemedText>
                {wide ? (
                  <View style={[styles.chips, styles.chipsWrapped]}>
                    {categories.map((c) => (
                      <Chip key={c.id} label={c.name} tone={CategoryTone[c.code] ?? 'sage'} icon={categoryIcon(c.code)} selected={categoryId === c.id} onPress={() => setCategoryId(categoryId === c.id ? null : c.id)} />
                    ))}
                  </View>
                ) : (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipScroll} contentContainerStyle={styles.chips}>
                    {categories.map((c) => (
                      <Chip key={c.id} label={c.name} tone={CategoryTone[c.code] ?? 'sage'} icon={categoryIcon(c.code)} selected={categoryId === c.id} onPress={() => setCategoryId(categoryId === c.id ? null : c.id)} />
                    ))}
                  </ScrollView>
                )}
              </View>
              {isMeal ? (
                <Reveal y={6}>
                  <View style={styles.meal}>
                    <ThemedText type="label" themeColor="textSecondary">
                      Who was the meal for?
                    </ThemedText>
                    <View style={[styles.chips, styles.chipsWrapped]}>
                      <Chip label="Just me" tone={mealTone} icon={{ ios: 'person.fill', android: 'person', web: 'person' }} selected={mealKind === null} onPress={() => setMealKind(null)} />
                      <Chip label="Team meal" tone={mealTone} icon={{ ios: 'person.3.fill', android: 'groups', web: 'groups' }} selected={mealKind === 'team'} onPress={() => setMealKind('team')} />
                      <Chip label="Client meal" tone={mealTone} icon={{ ios: 'briefcase.fill', android: 'business_center', web: 'business_center' }} selected={mealKind === 'client'} onPress={() => setMealKind('client')} />
                    </View>
                    {mealKind === 'team' ? (
                      <View style={styles.mealBlock}>
                        <ThemedText type="small" themeColor="textSecondary">
                          Pick everyone else from the company who was there. At least one name is needed.
                        </ThemedText>
                        {colleagues === null ? (
                          <ActivityIndicator color={theme.accent} style={styles.mealWait} />
                        ) : pickable.length > 0 ? (
                          <View style={[styles.chips, styles.chipsWrapped]}>
                            {pickable.map((c) => {
                              const on = team.some((t) => t.id === c.id);
                              return <Chip key={c.id} label={c.name} selected={on} onPress={() => setTeam((prev) => (on ? prev.filter((t) => t.id !== c.id) : [...prev, c]))} />;
                            })}
                          </View>
                        ) : null}
                        <Field label="Anyone not in the list" value={otherNames} onChangeText={setOtherNames} placeholder="Names, separated by commas" autoCapitalize="words" />
                      </View>
                    ) : null}
                    {mealKind === 'client' ? (
                      <View style={styles.mealBlock}>
                        <ThemedText type="small" themeColor="textSecondary">
                          Give the number of client guests, their names, or both.
                        </ThemedText>
                        <Field label="Number of client guests" value={clientPax} onChangeText={setClientPax} placeholder="e.g. 3" keyboardType="number-pad" maxLength={3} />
                        <Field label="Client names" value={clientNames} onChangeText={setClientNames} placeholder="Names, separated by commas" autoCapitalize="words" />
                      </View>
                    ) : null}
                  </View>
                </Reveal>
              ) : null}
              <Field label="Vendor" value={vendor} onChangeText={setVendor} placeholder="Who you paid" flashKey={filled} flashDelay={80} />
              <FieldGroup>
                <Field label="Date" value={spentOn} onChangeText={setSpentOn} placeholder="DD/MM/YYYY" error={dateError} keyboardType="numbers-and-punctuation" flashKey={filled} flashDelay={160} />
                <Field label={`Amount (${currency})`} value={amount} onChangeText={setAmount} placeholder="0" keyboardType="decimal-pad" flashKey={filled} flashDelay={240} />
                <Field label="Tax" value={tax} onChangeText={setTax} placeholder="0" keyboardType="decimal-pad" flashKey={filled} flashDelay={320} />
              </FieldGroup>
              <Field label="Notes" value={notes} onChangeText={setNotes} placeholder="Anything your manager should know" multiline />
            </View>

            <SectionTitle trailing={<Chip label="Add line" onPress={() => setLines((prev) => [...prev, newLine()])} />}>Line items</SectionTitle>
            {lines.length === 0 ? (
              <ThemedText type="small" themeColor="textSecondary" style={styles.hint}>
                Optional. Itemise when the receipt lists several things.
              </ThemedText>
            ) : null}
            <View style={styles.form}>
              {lines.map((line, i) => (
                <Reveal key={line.key} y={8} delay={Math.min(i, 6) * 40}>
                  <View style={styles.lineRow}>
                    <View style={styles.lineDesc}>
                      <Field label="Item" value={line.description} onChangeText={(v) => updateLine(line.key, { description: v })} placeholder="Description" />
                    </View>
                    <View style={styles.lineQty}>
                      <Field label="Qty" value={line.quantity} onChangeText={(v) => updateLine(line.key, { quantity: v })} placeholder="1" keyboardType="decimal-pad" />
                    </View>
                    <View style={styles.lineAmt}>
                      <Field label="Amount" value={line.amount} onChangeText={(v) => updateLine(line.key, { amount: v })} placeholder="0" keyboardType="decimal-pad" />
                    </View>
                    <Tap accessibilityRole="button" accessibilityLabel="Remove line" hitSlop={8} scale={0.8} onPress={() => setLines((prev) => prev.filter((l) => l.key !== line.key))} style={styles.lineRemove}>
                      <SymbolView name={{ ios: 'minus.circle.fill', android: 'remove_circle', web: 'remove_circle' }} size={22} tintColor={theme.danger} />
                    </Tap>
                  </View>
                </Reveal>
              ))}
            </View>

            {flags.length > 0 ? (
              <Reveal y={8}>
                <SectionTitle>Policy check</SectionTitle>
                <FlagList flags={flags} />
              </Reveal>
            ) : (
              <Presence visible={parsedAmount > 0} y={4}>
                <ThemedText type="small" style={[styles.hint, { color: theme.success, fontWeight: 600 }]}>
                  Ready to submit.
                </ThemedText>
              </Presence>
            )}

            <Presence visible={error !== null} y={6}>
              <ThemedText type="small" style={[styles.hint, { color: theme.danger }]}>
                {error}
              </ThemedText>
            </Presence>

            <View style={styles.actions}>
              <Button title={canSubmit ? 'Save draft' : 'Save changes'} variant={canSubmit ? 'secondary' : 'primary'} loading={saving === 'draft'} disabled={saving !== null || uploading} onPress={() => save(false)} style={canSubmit ? undefined : styles.submit} />
              {canSubmit ? (
                <Button
                  title={parsedAmount > 0 ? `Submit ${formatMoney(parsedAmount, currency)}` : 'Submit'}
                  loading={saving === 'submit'}
                  disabled={saving !== null || uploading || blocked}
                  icon={{ ios: 'paperplane.fill', android: 'send', web: 'send' }}
                  onPress={() => save(true)}
                  style={styles.submit}
                />
              ) : null}
            </View>
          </>
        </Screen>
      </KeyboardAvoidingView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  receiptRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.two },
  thumb: { width: 96, height: 120, borderRadius: Radius.medium, overflow: 'hidden' },
  pdf: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: Spacing.one },
  removeOuter: { position: 'absolute', top: 6, right: 6 },
  remove: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center', shadowOpacity: 0.2, shadowRadius: 6, shadowOffset: { width: 0, height: 2 } },
  pickers: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.two },
  phoneNote: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.two + Spacing.half },
  phoneNoteText: { flex: 1, lineHeight: 20 },
  extractionNote: { marginTop: Spacing.three },
  form: { paddingHorizontal: Spacing.three, gap: Spacing.three, paddingTop: Spacing.two },
  chipsWrap: { gap: Spacing.one },
  chipScroll: { flexGrow: 0 },
  chips: { flexDirection: 'row', gap: Spacing.two, paddingVertical: Spacing.one },
  chipsWrapped: { flexWrap: 'wrap' },
  meal: { gap: Spacing.one },
  mealBlock: { gap: Spacing.two, paddingTop: Spacing.one },
  mealWait: { alignSelf: 'flex-start', paddingVertical: Spacing.two },
  hint: { paddingHorizontal: Spacing.three, paddingTop: Spacing.two, lineHeight: 20 },
  lineRow: { flexDirection: 'row', alignItems: 'flex-end', gap: Spacing.two },
  lineDesc: { flex: 3 },
  lineQty: { flex: 1 },
  lineAmt: { flex: 1.4 },
  lineRemove: { height: 48, justifyContent: 'center' },
  actions: { flexDirection: 'row', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingTop: Spacing.four },
  submit: { flex: 1 },
});
