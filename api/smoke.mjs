#!/usr/bin/env node
// End-to-end smoke test against a dev API seeded with SNAPCLAIM_SEED_DEV=true.
//   node api/smoke.mjs http://localhost:8097
// Walks the whole flow: employee uploads a receipt and files a claim, it passes
// two levels of approval (manager, then director), the director reviews the
// month, exports one person's claims, sends them to accounts and closes it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = (process.argv[2] ?? 'http://localhost:8097').replace(/\/$/, '');
let step = 0;
const log = (msg) => console.log(`${String(++step).padStart(2, '0')}. ${msg}`);

async function call(method, path, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, data, headers: res.headers };
}

async function login(email, password) {
  const r = await call('POST', '/api/v1/auth/login', { body: { email, password } });
  assert.equal(r.status, 200, `login ${email}: ${JSON.stringify(r.data)}`);
  return r.data;
}

// A synthetic Cafe Coffee Day bill (app/scripts/receipt-fixture.cjs renders it) so OCR has something to read.
const png = readFileSync(joinPath(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'receipt-sample.png'));
const today = new Date();
const period = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
const spentOn = today.toISOString().slice(0, 10);

const health = await call('GET', '/health');
assert.equal(health.data.status, 'ok');
log(`API healthy at ${base}`);

const ravi = await login('ravi@snapclaim.local', 'Employee123!');
assert.equal(ravi.user.role, 'employee');
log(`Signed in as ${ravi.user.full_name} (${ravi.company.name}, ${ravi.company.currency})`);

// Approval in levels: Ravi's claims go to the manager first, then the director.
const manager = await login('manager@snapclaim.local', 'Manager123!');
const director = await login('director@snapclaim.local', 'Director123!');
const anita = await login('anita@snapclaim.local', 'Employee123!');
const superAdmin = await login('admin@snapclaim.local', 'ChangeMe123!');
const superToken = superAdmin.access_token;
const admin = (method, path, body) => call(method, `/api/v1/admin${path}`, { token: superToken, body });
const raviProfile = { email: ravi.user.email, full_name: ravi.user.full_name, role: 'employee', employee_code: ravi.user.employee_code, department: ravi.user.department };
const twoLevels = [manager.user.id, director.user.id];
const setApprovers = (ids) => call('PUT', `/api/v1/admin/users/${ravi.user.id}`, { token: superToken, body: { ...raviProfile, approver_ids: ids } });
for (const [bad, why] of [[[ravi.user.id], 'themself'], [[manager.user.id, manager.user.id], 'the same person twice'], [[anita.user.id], 'an employee']]) {
  const refused = await setApprovers(bad);
  assert.equal(refused.status, 400, `approvers cannot be ${why}: ${JSON.stringify(refused.data)}`);
}
const chained = await setApprovers(twoLevels);
assert.equal(chained.status, 200, JSON.stringify(chained.data));
assert.deepEqual(chained.data.approvers.map((a) => a.id), twoLevels, 'the approvers come back in order');
assert.equal(chained.data.manager_id, manager.user.id, 'the first approver is also the manager');
log(`Approvers for ${ravi.user.full_name}: ${chained.data.approvers.map((a) => a.full_name).join(', then ')}; themself, a repeat and an employee are refused`);

const cats = await call('GET', '/api/v1/categories', { token: ravi.access_token });
assert.ok(cats.data.items.length >= 5, 'categories seeded');
const meals = cats.data.items.find((c) => c.code === 'meals');
log(`${cats.data.items.length} categories; meals = ${meals.id}`);

// This test is run many times in one month, which would carry Ravi over the monthly meal limit. A limit of his own,
// set for the person, comes before the company's; the per-claim limit, which his own rule leaves unset, stays the company's.
const roomy = await admin('PUT', `/policy?userId=${ravi.user.id}`, [{ category_id: meals.id, max_per_month: 100000000 }]);
assert.equal(roomy.status, 200, JSON.stringify(roomy.data));
assert.ok(roomy.data.rules.some((r) => r.user_id === ravi.user.id && r.user_name === ravi.user.full_name && r.max_per_claim === null), 'a limit for one person is kept beside the rules for everyone');

const caps = await call('GET', '/api/v1/receipts/capabilities', { token: ravi.access_token });
log(`Receipt extraction ${caps.data.extraction_enabled ? 'enabled (' + caps.data.model + ')' : 'disabled (no SNAPCLAIM_OCR_URL)'}`);

const form = new FormData();
form.append('file', new Blob([png], { type: 'image/png' }), 'receipt.png');
const upload = await call('POST', '/api/v1/receipts/', { token: ravi.access_token, form });
assert.equal(upload.status, 200, JSON.stringify(upload.data));
const receipt = upload.data;
log(`Uploaded receipt ${receipt.id} (${receipt.byte_size} bytes, extraction ${receipt.extraction_status})`);

if (caps.data.extraction_enabled) {
  assert.equal(receipt.extraction_status, 'done', `extraction: ${receipt.extraction_error}`);
  const x = receipt.extraction;
  assert.equal(x.is_receipt, true);
  assert.equal(x.total, 819, `total read as ${x.total}`);
  assert.equal(x.spent_on, '2026-03-12', `date read as ${x.spent_on}`);
  assert.match(x.vendor ?? '', /cafe\s*coffee\s*day/i, `vendor read as ${x.vendor}`);
  assert.equal(x.category, 'meals', `category guessed as ${x.category}`);
  assert.equal(x.currency, 'INR');
  assert.equal(x.tax, 39, `tax read as ${x.tax}`);
  assert.match(x.invoice_no ?? '', /0142/, `invoice read as ${x.invoice_no}`);
  log(`OCR read ${x.vendor} · ${x.spent_on} · ${x.currency} ${x.total} (tax ${x.tax}) · ${x.category} · ${x.lines.length} line(s) · ${x.confidence} confidence`);
}

const check = await call('POST', '/api/v1/policy/check', {
  token: ravi.access_token,
  body: { category_id: meals.id, amount: 1800, spent_on: spentOn, has_receipt: true, vendor: 'Saravana Bhavan' },
});
assert.equal(check.status, 200);
// A claim above a limit is not something the person filing it is told; the super admin, filing their own, is.
const isLimit = (f) => f.code === 'over_claim_cap' || f.code === 'over_month_cap';
assert.ok(!check.data.flags.some(isLimit), 'the person filing is not told the meal is over 1500');
const checkAsSuper = await call('POST', '/api/v1/policy/check', { token: superToken, body: { category_id: meals.id, amount: 1800, spent_on: spentOn, has_receipt: true, vendor: 'Saravana Bhavan' } });
assert.ok(checkAsSuper.data.flags.some((f) => f.code === 'over_claim_cap'), 'meal over 1500 should be flagged');
const rulesFor = async (token) => (await call('GET', '/api/v1/policy', { token })).data.items;
assert.ok((await rulesFor(ravi.access_token)).every((r) => r.max_per_claim === null && r.max_per_month === null), 'the limits themselves are not sent to the people who file');
assert.ok((await rulesFor(ravi.access_token)).some((r) => r.receipt_required_above > 0), 'what they have to follow when filing still is');
assert.ok((await rulesFor(superToken)).some((r) => r.max_per_claim === 1500), 'the super admin reads the limits');
log(`Policy check: the person filing sees ${check.data.flags.length} flag(s), the super admin sees ${checkAsSuper.data.flags.map((f) => f.code).join(', ')}`);

const blocked = await call('POST', '/api/v1/claims/', {
  token: ravi.access_token,
  body: { title: 'No receipt', category_id: meals.id, amount: 900, spent_on: spentOn, submit: true },
});
assert.equal(blocked.status, 422, 'submitting above the receipt threshold without a receipt must be blocked');
log(`Submission without receipt blocked: ${blocked.data.error.message}`);

const created = await call('POST', '/api/v1/claims/', {
  token: ravi.access_token,
  body: {
    title: 'Client lunch', category_id: meals.id, vendor: 'Saravana Bhavan', spent_on: spentOn, amount: 1800, tax_amount: 86,
    notes: 'Lunch with the Delhi team', lines: [{ description: 'Thali x3', quantity: 3, unit_price: 500, amount: 1500 }, { description: 'Coffee', quantity: 3, amount: 300 }],
    receipt_ids: [receipt.id], submit: true,
  },
});
assert.equal(created.status, 201, JSON.stringify(created.data));
const claim = created.data.claim;
assert.equal(claim.status, 'submitted');
assert.equal(created.data.receipts.length, 1);
assert.equal(claim.approval_levels, 2, 'the claim took both levels');
assert.equal(claim.waiting_level, 1);
assert.equal(claim.waiting_on_id, manager.user.id, 'it waits on the first approver');
assert.deepEqual(created.data.approvals.map((a) => [a.level, a.approver_id, a.status]), [[1, manager.user.id, 'pending'], [2, director.user.id, 'pending']]);
log(`Claim #${claim.claim_no} submitted for ${claim.amount} with ${claim.policy_flags.length} flag(s); level 1 of 2 is with ${claim.waiting_on_name}`);

const mine = await call('GET', '/api/v1/claims/?scope=mine', { token: ravi.access_token });
assert.ok(mine.data.items.some((c) => c.id === claim.id));
log(`Employee sees ${mine.data.total} claim(s) of their own`);

const peek = await call('GET', `/api/v1/claims/${claim.id}`, { token: anita.access_token });
assert.equal(peek.status, 403, 'another employee cannot read the claim');
log('Another employee is refused the claim');

const queue = await call('GET', '/api/v1/approvals/', { token: manager.access_token });
assert.ok(queue.data.items.some((c) => c.id === claim.id), 'claim is in the manager queue');
// Above the meal limit: its approver sees that, with the limit; the person who filed it sees a claim like any other.
assert.ok(!claim.policy_flags.some(isLimit) && claim.over_limit === false && claim.exception === null, 'the person who filed it is not told it is above the limit');
const flaggedForApprover = queue.data.items.find((c) => c.id === claim.id);
assert.equal(flaggedForApprover.over_limit, true, 'its approver is');
assert.match(flaggedForApprover.policy_flags.find((f) => f.code === 'over_claim_cap').message, /limit of 1,500 \(Meals, company-wide\)/);
const register = async (state) => (await call('GET', `/api/v1/approvals/over-limit?state=${state}`, { token: superToken })).data;
const waitingNow = await register('waiting');
assert.ok(waitingNow.items.some((c) => c.id === claim.id), 'the super admin has it on the list of claims above their limits');
assert.equal((await call('GET', '/api/v1/approvals/over-limit', { token: director.access_token })).status, 403, 'that list is the super admin\'s');
log(`Manager queue: ${queue.data.total} pending, ${queue.data.flagged} flagged, total ${queue.data.total_amount}`);

const image = await call('GET', `/api/v1/receipts/${receipt.id}/image`, { token: manager.access_token });
assert.equal(image.status, 200);
log(`Manager can open the receipt image (${image.data.byteLength} bytes)`);

// Comments: the approver asks about a receipt, the submitter answers; each sees what is new to them.
const say = (token, body) => call('POST', `/api/v1/claims/${claim.id}/comments`, { token, body });
const listed = async (token, path) => (await call('GET', path, { token })).data.items.find((c) => c.id === claim.id);
assert.equal((await say(anita.access_token, { body: 'Not mine to see' })).status, 403, 'someone who cannot see the claim cannot comment on it');
assert.equal((await say(manager.access_token, { body: '   ' })).status, 400);
assert.equal((await say(manager.access_token, { body: 'About another receipt', receipt_id: '00000000-0000-0000-0000-000000000001' })).status, 400, 'a comment can only be about a receipt on the claim');
const question = await say(manager.access_token, { body: 'Who was at this lunch?', receipt_id: receipt.id });
assert.equal(question.status, 200, JSON.stringify(question.data));
assert.deepEqual(question.data.comments.map((m) => [m.author_tag, m.receipt_id, m.mine, m.is_new]), [['approver', receipt.id, true, false]]);
assert.deepEqual(((c) => [c.comments, c.unread_comments])(await listed(ravi.access_token, '/api/v1/claims/?scope=mine')), [1, 1], 'the submitter\'s list shows one new comment');
const read = (await call('GET', `/api/v1/claims/${claim.id}`, { token: ravi.access_token })).data;
assert.equal(read.comments[0].is_new, true, 'opening the claim shows it as new');
assert.equal((await listed(ravi.access_token, '/api/v1/claims/?scope=mine')).unread_comments, 0, 'and after that it is read');
const answer = await say(ravi.access_token, { body: 'The Delhi team, three of us.', parent_id: read.comments[0].id });
assert.deepEqual(answer.data.comments.map((m) => [m.author_tag, m.parent_id]), [['approver', null], ['submitter', read.comments[0].id]], 'a reply hangs under the comment it answers');
assert.equal((await listed(manager.access_token, '/api/v1/approvals/')).unread_comments, 1, 'the approver\'s queue shows the reply as new');
assert.deepEqual(answer.data.events.filter((e) => /commented|replied/.test(e.action)).map((e) => e.action), ['commented', 'replied'], 'both are in the claim\'s history');
log('Approver asked about a receipt and the submitter replied; each list shows what is new, and an outsider cannot comment');

// An edit records what changed, field by field; here the approver corrects the vendor.
const corrected = await call('PUT', `/api/v1/claims/${claim.id}`, {
  token: manager.access_token,
  body: {
    title: 'Client lunch', category_id: meals.id, vendor: 'Saravana Bhavan, CP', spent_on: spentOn, amount: 1800, tax_amount: 86, notes: 'Lunch with the Delhi team',
    lines: [{ description: 'Thali x3', quantity: 3, unit_price: 500, amount: 1500 }, { description: 'Coffee', quantity: 3, amount: 300 }], receipt_ids: [receipt.id],
  },
});
assert.equal(corrected.status, 200, JSON.stringify(corrected.data));
assert.equal(corrected.data.receipts.length, 1, 'the receipt stays on the claim when an approver saves it');
const vendorEdit = corrected.data.events.at(-1);
assert.equal(vendorEdit.action, 'updated');
assert.deepEqual(vendorEdit.details.changes, [{ field: 'vendor', label: 'Vendor', from: 'Saravana Bhavan', to: 'Saravana Bhavan, CP' }], 'only the vendor changed, and the record says from what to what');
log(`Approver corrected the vendor; the history records "${vendorEdit.details.changes[0].from}" -> "${vendorEdit.details.changes[0].to}"`);

// A copy of the receipt to keep, named after its claim; taking one is recorded.
const copy = await call('GET', `/api/v1/receipts/${receipt.id}/download`, { token: manager.access_token });
assert.equal(copy.status, 200);
assert.ok(copy.headers.get('content-disposition').includes(`Receipt-claim-${claim.claim_no}.png`), copy.headers.get('content-disposition'));
assert.equal(copy.data.byteLength, png.length, 'the copy is the file that was uploaded');
assert.equal((await call('GET', `/api/v1/receipts/${receipt.id}/download`, { token: anita.access_token })).status, 403);
log(`Receipt downloads as Receipt-claim-${claim.claim_no}.png; another employee is refused`);

// The audit trail has all of it, can be narrowed to this claim or to dates, and comes away as an Excel sheet.
const trail = (await call('GET', `/api/v1/audit/?q=${claim.id}&limit=200`, { token: director.access_token })).data;
for (const action of ['claim.create', 'claim.submit', 'claim.comment', 'claim.edit_as_approver'])
  assert.ok(trail.items.some((e) => e.action === action), `the audit trail has ${action} for this claim`);
assert.deepEqual(trail.items.find((e) => e.action === 'claim.edit_as_approver').details.changes.map((c) => c.field), ['vendor']);
assert.ok((await call('GET', `/api/v1/audit/?q=${receipt.id}`, { token: director.access_token })).data.items.some((e) => e.action === 'receipt.download'), 'and the download');
const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
assert.equal((await call('GET', `/api/v1/audit/?from=${tomorrow}`, { token: director.access_token })).data.total, 0, 'nothing is dated after today');
const auditSheet = await call('GET', `/api/v1/audit/export.xlsx?q=${claim.id}`, { token: director.access_token });
assert.equal(auditSheet.status, 200);
assert.equal(Buffer.from(auditSheet.data).subarray(0, 2).toString('latin1'), 'PK', 'the export is a real Excel file');
assert.equal((await call('GET', '/api/v1/audit/export.xlsx', { token: manager.access_token })).status, 403);
log(`Audit trail: ${trail.total} entries for this claim, narrowed by date, exported as Excel (${Math.round(auditSheet.data.byteLength / 1024)} KB)`);

// Meals: a team meal names at least one other employee; a client meal gives the number of guests or their names.
const colleagues = (await call('GET', '/api/v1/colleagues', { token: ravi.access_token })).data.items;
assert.ok(colleagues.some((p) => p.id === anita.user.id) && !colleagues.some((p) => p.id === ravi.user.id), 'colleagues are everyone but oneself');
const meal = (body) => call('POST', '/api/v1/claims/', { token: ravi.access_token, body: { title: 'Team dinner', category_id: meals.id, amount: 150, spent_on: spentOn, ...body } });
assert.equal((await meal({ meal_kind: 'team' })).status, 400, 'a team meal with nobody else named is refused');
assert.equal((await meal({ meal_kind: 'team', meal_people: [{ id: ravi.user.id }] })).status, 400, 'oneself does not count');
assert.equal((await meal({ meal_kind: 'client' })).status, 400, 'a client meal with neither a count nor a name is refused');
const team = await meal({ meal_kind: 'team', meal_people: [{ id: anita.user.id }, { name: 'Vikram from the Pune office' }] });
assert.equal(team.status, 201, JSON.stringify(team.data));
assert.equal(team.data.claim.meal.words, `Team meal with ${anita.user.full_name}, Vikram from the Pune office`);
const withClient = await meal({ meal_kind: 'client', meal_pax: 3, meal_people: [{ name: 'Mr Rao' }] });
assert.equal(withClient.data.claim.meal.words, 'Client meal, 3 guests: Mr Rao');
const notAMeal = await call('POST', '/api/v1/claims/', { token: ravi.access_token, body: { title: 'Cab', category_id: cats.data.items.find((c) => c.code === 'travel').id, amount: 150, spent_on: spentOn, meal_kind: 'team', meal_people: [{ id: anita.user.id }] } });
assert.equal(notAMeal.data.claim.meal, null, 'only a meal has company to record');
for (const made of [team, withClient, notAMeal]) assert.equal((await call('DELETE', `/api/v1/claims/${made.data.claim.id}`, { token: ravi.access_token })).status, 204);
log(`Team meal: "${team.data.claim.meal.words}". Client meal: "${withClient.data.claim.meal.words}". Neither is accepted without its people`);

// Level 2 cannot go first.
const early = await call('GET', '/api/v1/approvals/', { token: director.access_token });
assert.ok(!early.data.items.some((c) => c.id === claim.id), 'the claim is not in the second approver\'s queue yet');
const jump = await call('POST', '/api/v1/approvals/decide', { token: director.access_token, body: { claim_ids: [claim.id], decision: 'approve', note: null } });
assert.deepEqual(jump.data.decided, []);
assert.equal(jump.data.skipped[0].reason, 'not_your_turn', 'the second approver cannot decide before the first');
log('The second approver neither sees the claim in their queue nor can decide it early');

const decide = await call('POST', '/api/v1/approvals/decide', { token: manager.access_token, body: { claim_ids: [claim.id], decision: 'approve', note: 'OK, team lunch' } });
assert.equal(decide.status, 200);
assert.deepEqual(decide.data.decided, [claim.id]);
assert.deepEqual(decide.data.forwarded.map((f) => [f.id, f.to, f.level]), [[claim.id, director.user.full_name, 2]], 'it moves to level 2');
const between = (await call('GET', `/api/v1/claims/${claim.id}`, { token: ravi.access_token })).data;
assert.equal(between.claim.status, 'submitted', 'one approval of two leaves it pending');
assert.equal(between.claim.waiting_level, 2);
assert.equal(between.claim.waiting_on_id, director.user.id);
assert.deepEqual(between.approvals.map((a) => a.status), ['approved', 'pending']);
const again = await call('POST', '/api/v1/approvals/decide', { token: manager.access_token, body: { claim_ids: [claim.id], decision: 'approve', note: null } });
assert.equal(again.data.skipped[0]?.reason, 'not_your_turn', 'the first approver cannot approve twice');
const notYet = await call('GET', `/api/v1/months/${period}/accounts/${ravi.user.id}`, { token: director.access_token });
assert.ok(!notYet.data.rows.some((r) => r.claim_no === claim.claim_no), 'a claim between levels is not payable yet');
log(`Manager approved level 1; the claim is still pending, now with ${between.claim.waiting_on_name}`);

const final = await call('POST', '/api/v1/approvals/decide', { token: director.access_token, body: { claim_ids: [claim.id], decision: 'approve', note: null } });
assert.deepEqual(final.data.decided, [claim.id]);
// Above its limit: both approvers have approved it, and it is still not approved. It waits for the super admin.
assert.deepEqual(final.data.forwarded.map((f) => [f.id, f.to]), [[claim.id, 'the super admin']]);
const onHold = (await call('GET', `/api/v1/claims/${claim.id}`, { token: ravi.access_token })).data;
assert.equal(onHold.claim.status, 'submitted', 'a claim above its limit is not approved by its approvers alone');
assert.equal(onHold.claim.waiting_on_id, null);
assert.deepEqual(onHold.approvals.map((a) => a.status), ['approved', 'approved']);
assert.ok((await register('waiting')).ready >= 1, 'the list counts it as ready for the super admin');
const asSuper = (await call('GET', `/api/v1/claims/${claim.id}`, { token: superToken })).data;
assert.deepEqual([asSuper.permissions.can_allow_exception, asSuper.permissions.approve_needs_reason], [true, true]);
const bare = await call('POST', '/api/v1/approvals/decide', { token: superToken, body: { claim_ids: [claim.id], decision: 'approve', note: null } });
assert.equal(bare.data.skipped[0]?.reason, 'needs_exception', 'the super admin cannot approve it without saying why');
assert.equal((await call('POST', `/api/v1/claims/${claim.id}/exception`, { token: director.access_token, body: { note: 'Fine by me' } })).status, 403, 'only the super admin allows an exception');
assert.equal((await call('POST', `/api/v1/claims/${claim.id}/exception`, { token: superToken, body: { note: ' ' } })).status, 400, 'and only with a reason');
const allowed = await call('POST', `/api/v1/claims/${claim.id}/exception`, { token: superToken, body: { note: 'Client visit, agreed beforehand' } });
assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
assert.equal(allowed.data.claim.status, 'approved', 'allowing it once its approvers are done approves it');
assert.deepEqual([allowed.data.claim.exception.note, allowed.data.claim.exception.by_name], ['Client visit, agreed beforehand', superAdmin.user.full_name]);
assert.ok(allowed.data.events.some((e) => e.action === 'exception_allowed'));
const done = (await call('GET', `/api/v1/claims/${claim.id}`, { token: ravi.access_token })).data;
assert.equal(done.claim.status, 'approved');
assert.equal(done.claim.decided_by_name, superAdmin.user.full_name);
assert.ok(done.claim.exception === null && done.claim.over_limit === false && done.claim.decision_note === null && !done.claim.policy_flags.some(isLimit), 'the person who filed it sees an approved claim and nothing about the limit');
assert.ok(!done.events.some((e) => /exception/.test(e.action)) && !JSON.stringify(done).includes('agreed beforehand'), 'nor the exception or its reason, anywhere in what they are sent');
assert.ok((await register('allowed')).items.some((c) => c.id === claim.id), 'it is on the list of exceptions allowed');
assert.ok((await call('GET', `/api/v1/audit/?q=${claim.id}&limit=200`, { token: director.access_token })).data.items.some((e) => e.action === 'approval.exception'), 'and in the audit trail');
log('Director approved level 2; above its limit, the claim waited for the super admin, who allowed it as an exception with a reason. The person who filed it was told none of that');

// A second claim: the super admin stands in at level 1, level 2 rejects, and it starts again from level 1.
const second = (await call('POST', '/api/v1/claims/', { token: ravi.access_token, body: { title: 'Tea for visitors', category_id: meals.id, amount: 150, spent_on: spentOn, submit: true } })).data;
assert.equal(second.claim.status, 'submitted', JSON.stringify(second));
const decideAs = (token, decision, note = null) => call('POST', '/api/v1/approvals/decide', { token, body: { claim_ids: [second.claim.id], decision, note } });
const everything = await call('GET', '/api/v1/approvals/', { token: superToken });
assert.ok(everything.data.items.some((c) => c.id === second.claim.id && c.waiting_on_id === manager.user.id), 'the super admin sees claims waiting on other approvers');
assert.ok(everything.data.elsewhere >= 1, 'and they are counted apart from their own');
const stoodIn = await decideAs(superToken, 'approve');
assert.deepEqual(stoodIn.data.forwarded.map((f) => f.to), [director.user.full_name], 'standing in at level 1 passes it to level 2');
const rejected = await decideAs(director.access_token, 'reject', 'Use the pantry budget');
assert.deepEqual(rejected.data.decided, [second.claim.id]);
const sentBack = (await call('GET', `/api/v1/claims/${second.claim.id}`, { token: ravi.access_token })).data;
assert.equal(sentBack.claim.status, 'rejected', 'a rejection at level 2 rejects the claim');
assert.equal(sentBack.claim.decision_note, 'Use the pantry budget');
assert.deepEqual(sentBack.approvals.map((a) => [a.status, a.decided_by_name]), [['approved', superAdmin.user.full_name], ['rejected', null]], 'level 1 shows who stood in');
const resubmitted = await call('POST', `/api/v1/claims/${second.claim.id}/submit`, { token: ravi.access_token });
assert.equal(resubmitted.data.claim.waiting_level, 1, 'a resubmitted claim starts again from level 1');
assert.deepEqual(resubmitted.data.approvals.map((a) => a.status), ['pending', 'pending']);
log('Super admin stood in at level 1, level 2 rejected with a note, and the resubmitted claim starts from level 1');

// Changing a person's approvers moves their waiting claims onto the new order.
await decideAs(manager.access_token, 'approve');
const shrunk = await setApprovers([manager.user.id]);
assert.equal(shrunk.status, 200, JSON.stringify(shrunk.data));
const settled = (await call('GET', `/api/v1/claims/${second.claim.id}`, { token: ravi.access_token })).data;
assert.equal(settled.claim.status, 'approved', 'with the second approver removed, the first approval is enough');
assert.equal((await setApprovers(twoLevels)).status, 200);
log('Removing the second approver approved the claim that was waiting on them; both approvers are back');

const month = await call('GET', `/api/v1/months/${period}`, { token: director.access_token });
assert.equal(month.status, 200);
assert.ok(month.data.month.approved >= 1);
log(`Director month view: ${month.data.month.approved} approved, ${month.data.by_employee.length} employee(s), ${month.data.flagged.length} flagged`);

// People: an admin onboards employees and approvers; the senior roles stay with the super admin.
const stamp = Date.now().toString(36);
// manager_id alone is what an older copy of the app sends: it becomes the only approver.
const newcomer = { email: `smoke-${stamp}@snapclaim.local`, full_name: 'Smoke Newcomer', role: 'employee', manager_id: manager.user.id, password: 'Welcome123!' };
const onboarded = await call('POST', '/api/v1/admin/users', { token: director.access_token, body: newcomer });
assert.equal(onboarded.status, 201, JSON.stringify(onboarded.data));
assert.equal(onboarded.data.role, 'employee');
assert.deepEqual(onboarded.data.approvers.map((a) => a.id), [manager.user.id]);
log(`Admin onboarded ${onboarded.data.full_name} as employee`);

const promoted = await call('PUT', `/api/v1/admin/users/${onboarded.data.id}`, { token: director.access_token, body: { ...newcomer, role: 'approver', password: null } });
assert.equal(promoted.status, 200, JSON.stringify(promoted.data));
assert.equal(promoted.data.role, 'approver');
log('Admin made them an approver');

const noAdmin = await call('POST', '/api/v1/admin/users', { token: director.access_token, body: { ...newcomer, email: `smoke-${stamp}-b@snapclaim.local`, role: 'admin' } });
assert.equal(noAdmin.status, 403, JSON.stringify(noAdmin.data));
const noElevate = await call('PUT', `/api/v1/admin/users/${onboarded.data.id}`, { token: director.access_token, body: { ...newcomer, role: 'super_admin', password: null } });
assert.equal(noElevate.status, 403, JSON.stringify(noElevate.data));
log('Admin cannot create an admin or raise anyone to super admin');

const noTouch = await call('PUT', `/api/v1/admin/users/${superAdmin.user.id}`, { token: director.access_token, body: { email: superAdmin.user.email, full_name: superAdmin.user.full_name, role: 'super_admin', manager_id: null } });
assert.equal(noTouch.status, 403, JSON.stringify(noTouch.data));
const noReset = await call('POST', `/api/v1/admin/users/${superAdmin.user.id}/reset-password`, { token: director.access_token, body: { new_password: 'Nope12345!' } });
assert.equal(noReset.status, 403, JSON.stringify(noReset.data));
log('Admin cannot edit the super admin or reset their password');

// Forgot password. The answer is the same for an address nobody has, so it cannot be used to find accounts.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unknown = await call('POST', '/api/v1/auth/forgot-password', { body: { email: `nobody-${stamp}@snapclaim.local` } });
assert.equal(unknown.status, 200, JSON.stringify(unknown.data));
const forgot = await call('POST', '/api/v1/auth/forgot-password', { body: { email: newcomer.email } });
assert.equal(forgot.status, 200, JSON.stringify(forgot.data));
assert.deepEqual(forgot.data, unknown.data, 'a known and an unknown address get the same answer');
const badToken = await call('POST', '/api/v1/auth/reset-password', { body: { token: 'not-a-token', new_password: 'Whatever123!' } });
assert.equal(badToken.status, 400);
assert.equal(badToken.data.error.code, 'invalid_token');
log(`Forgot password answers the same for any address (delivery: ${forgot.data.delivery}); a made-up token is refused`);

if (forgot.data.delivery === 'email') {
  // SMTP is on: the link arrives in the dev mail sink (Mailpit).
  const mailpit = (process.env.SNAPCLAIM_MAILPIT ?? 'http://localhost:8025').replace(/\/$/, '');
  let token = null;
  for (let i = 0; i < 40 && !token; i++) {
    const found = await (await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent('to:' + newcomer.email)}`)).json();
    const id = found.messages?.[0]?.ID;
    if (id) {
      const mail = await (await fetch(`${mailpit}/api/v1/message/${id}`)).json();
      const m = /reset-password\?token=([A-Za-z0-9_%-]+)/.exec(mail.Text ?? '');
      if (m) token = decodeURIComponent(m[1]);
    }
    if (!token) await sleep(250);
  }
  assert.ok(token, 'the reset mail arrived with a link');
  const valid = await call('POST', '/api/v1/auth/reset-password/check', { body: { token } });
  assert.equal(valid.data.valid, true);
  const tooShort = await call('POST', '/api/v1/auth/reset-password', { body: { token, new_password: 'short' } });
  assert.equal(tooShort.status, 400);
  const reset = await call('POST', '/api/v1/auth/reset-password', { body: { token, new_password: 'Fresh12345!' } });
  assert.equal(reset.status, 204);
  const withNew = await call('POST', '/api/v1/auth/login', { body: { email: newcomer.email, password: 'Fresh12345!' } });
  assert.equal(withNew.status, 200, 'the new password signs in');
  const withOld = await call('POST', '/api/v1/auth/login', { body: { email: newcomer.email, password: newcomer.password } });
  assert.equal(withOld.status, 401, 'the old password no longer does');
  const again = await call('POST', '/api/v1/auth/reset-password', { body: { token, new_password: 'Another12345!' } });
  assert.equal(again.status, 400, 'a link works once');
  const spent = await call('POST', '/api/v1/auth/reset-password/check', { body: { token } });
  assert.equal(spent.data.valid, false);
  log('The mailed link set a new password once; the old password and a second use are refused');
} else {
  // No SMTP: the request is a flag for the people who can reset the password, and nobody else.
  const flagged = (await call('GET', '/api/v1/users', { token: director.access_token })).data.items.find((u) => u.id === onboarded.data.id);
  assert.ok(flagged.reset_requested_at, 'the admin sees the request');
  const hidden = (await call('GET', '/api/v1/users', { token: manager.access_token })).data.items.find((u) => u.id === onboarded.data.id);
  assert.equal(hidden.reset_requested_at ?? null, null, 'an approver does not');
  const settled = await call('POST', `/api/v1/admin/users/${onboarded.data.id}/reset-password`, { token: director.access_token, body: { new_password: 'Fresh12345!' } });
  assert.equal(settled.status, 204);
  const cleared = (await call('GET', '/api/v1/users', { token: director.access_token })).data.items.find((u) => u.id === onboarded.data.id);
  assert.equal(cleared.reset_requested_at ?? null, null, 'the reset settles the request');
  const withNew = await call('POST', '/api/v1/auth/login', { body: { email: newcomer.email, password: 'Fresh12345!' } });
  assert.equal(withNew.status, 200, 'the temporary password signs in');
  log('The request showed up for the admin only; their reset settled it and the temporary password signs in');
}

const noPolicy = await call('PUT', '/api/v1/admin/policy', { token: director.access_token, body: [] });
assert.equal(noPolicy.status, 403, 'policy stays super-admin only');
const madeAdmin = await call('PUT', `/api/v1/admin/users/${onboarded.data.id}`, { token: superToken, body: { ...newcomer, role: 'admin', password: null, is_active: false } });
assert.equal(madeAdmin.status, 200, JSON.stringify(madeAdmin.data));
log('Super admin can still hand out admin and deactivate the smoke account');

// Claims that need no approval: a setting on the person, and only a super admin's to give.
const trusted = { email: `trusted-${stamp}@snapclaim.local`, full_name: 'Smoke Trusted', role: 'employee', password: 'Welcome123!', approver_ids: [manager.user.id] };
assert.equal((await call('POST', '/api/v1/admin/users', { token: director.access_token, body: { ...trusted, auto_approve: true } })).status, 403, 'an admin cannot create someone whose claims need no approval');
const trustedUser = await call('POST', '/api/v1/admin/users', { token: director.access_token, body: trusted });
assert.equal(trustedUser.status, 201, JSON.stringify(trustedUser.data));
assert.equal(trustedUser.data.auto_approve, false);
const saveTrusted = (token, changes) => call('PUT', `/api/v1/admin/users/${trustedUser.data.id}`, { token, body: { ...trusted, password: null, ...changes } });
const trustedLogin = await login(trusted.email, trusted.password);
const fileAs = async (title) => (await call('POST', '/api/v1/claims/', { token: trustedLogin.access_token, body: { title, category_id: meals.id, amount: 120, spent_on: spentOn, submit: true } })).data;
const held = await fileAs('Courier to the lab');
assert.equal(held.claim.status, 'submitted', 'without the setting the claim waits for the approver');
assert.equal((await saveTrusted(director.access_token, { auto_approve: true })).status, 403, 'an admin cannot switch it on');
const switchedOn = await saveTrusted(superToken, { auto_approve: true });
assert.equal(switchedOn.status, 200, JSON.stringify(switchedOn.data));
assert.equal(switchedOn.data.auto_approve, true);
const released = (await call('GET', `/api/v1/claims/${held.claim.id}`, { token: trustedLogin.access_token })).data;
assert.deepEqual([released.claim.status, released.claim.decided_by_name, released.approvals.length], ['approved', null, 0], 'switching it on approves what was waiting, with nobody named as approver');
assert.match(released.events.at(-1).note, /automatically/);
const instant = await fileAs('Printouts');
assert.deepEqual([instant.claim.status, instant.claim.approval_levels, instant.claim.waiting_on_id], ['approved', 0, null], 'a new claim is approved the moment it is submitted');
assert.equal((await call('GET', '/api/v1/approvals/', { token: manager.access_token })).data.items.some((c) => c.id === instant.claim.id), false, 'and never reaches the approver\'s queue');
assert.equal((await saveTrusted(director.access_token, {})).data.auto_approve, true, 'a save that says nothing about it leaves it on');
// Needing no approval does not reach past a spending limit: a claim above theirs waits for the super admin like anybody's.
assert.equal((await admin('PUT', `/policy?userId=${trustedUser.data.id}`, [{ category_id: meals.id, max_per_claim: 100 }])).status, 200);
const tooMuch = await fileAs('Lunch for the couriers');
assert.deepEqual([tooMuch.claim.status, tooMuch.claim.approval_levels, tooMuch.claim.waiting_on_id, tooMuch.claim.over_limit], ['submitted', 0, null, false], 'above their limit it is not approved automatically, and they are not told why');
assert.equal((await saveTrusted(superToken, { auto_approve: true })).status, 200);
assert.equal((await call('GET', `/api/v1/claims/${tooMuch.claim.id}`, { token: trustedLogin.access_token })).data.claim.status, 'submitted', 'nor does a later save of the person settle it');
const letThrough = await call('POST', '/api/v1/approvals/decide', { token: superToken, body: { claim_ids: [tooMuch.claim.id], decision: 'approve', note: 'Agreed for the move' } });
assert.deepEqual(letThrough.data.decided, [tooMuch.claim.id]);
const through = (await call('GET', `/api/v1/claims/${tooMuch.claim.id}`, { token: superToken })).data;
assert.deepEqual([through.claim.status, through.claim.exception.note, through.claim.decision_note], ['approved', 'Agreed for the move', null], 'the super admin\'s approval with a reason is the exception');
assert.deepEqual(through.events.slice(-2).map((e) => e.action), ['exception_allowed', 'approved']);
assert.equal((await admin('PUT', `/policy?userId=${trustedUser.data.id}`, [])).status, 200);
const switchedOff = await saveTrusted(superToken, { auto_approve: false, is_active: false });
assert.equal(switchedOff.data.auto_approve, false);
log('Only a super admin can mark someone\'s claims as needing no approval; waiting claims are approved when it is switched on, new ones at once');

// Daily allowance: a fixed amount that lands on a person's sheet every day, already approved; Sundays only if theirs are paid.
const serverToday = (await call('GET', `/api/v1/admin/users/${ravi.user.id}/allowance`, { token: director.access_token })).data.today;
const dayBefore = (isoDay, n) => new Date(Date.parse(isoDay + 'T00:00:00Z') - n * 86400000).toISOString().slice(0, 10);
const isSunday = (isoDay) => new Date(isoDay + 'T00:00:00Z').getUTCDay() === 0;
const weekAgo = dayBefore(serverToday, 7);
const lastEight = Array.from({ length: 8 }, (_, i) => dayBefore(serverToday, 7 - i));
const workdays = lastEight.filter((d) => !isSunday(d));
const paidPerson = { email: `allowance-${stamp}@snapclaim.local`, full_name: 'Smoke Allowance', role: 'employee', password: 'Welcome123!', approver_ids: [manager.user.id] };
const withAllowance = await call('POST', '/api/v1/admin/users', { token: director.access_token, body: { ...paidPerson, daily_allowance: 250, da_sundays: false, da_from: weekAgo } });
assert.equal(withAllowance.status, 201, JSON.stringify(withAllowance.data));
assert.equal(withAllowance.data.daily_allowance, 250);
assert.equal(withAllowance.data.da_from, weekAgo);
const paidId = withAllowance.data.id;
const savePaid = (changes) => call('PUT', `/api/v1/admin/users/${paidId}`, { token: director.access_token, body: { ...paidPerson, password: null, ...changes } });
const allowanceOf = async () => (await call('GET', `/api/v1/admin/users/${paidId}/allowance?period=${serverToday.slice(0, 7)}`, { token: director.access_token })).data;
const entries = async () => (await call('GET', '/api/v1/claims/?scope=all&limit=1000&employeeId=' + paidId, { token: director.access_token })).data.items.filter((c) => c.kind === 'allowance');
let sheet = await entries();
assert.deepEqual(sheet.map((c) => c.spent_on).sort(), workdays, 'one entry for each day since the start, Sundays left out');
assert.ok(sheet.every((c) => c.status === 'approved' && c.amount === 250 && c.category?.name === 'Daily allowance'), 'each is approved, for the daily amount');
assert.equal((await savePaid({ daily_allowance: 250, da_sundays: false, da_from: weekAgo })).status, 200);
assert.equal((await entries()).length, workdays.length, 'saving the same settings again adds nothing');
log(`Daily allowance of 250 from ${weekAgo}: ${sheet.length} approved entries, none on a Sunday`);

// The person sees the entries but cannot change them; only an administrator takes a day off or puts it back.
const paid = await login(paidPerson.email, paidPerson.password);
const aDay = sheet.find((c) => c.spent_on === workdays[0]);
const theirs = (await call('GET', `/api/v1/claims/${aDay.id}`, { token: paid.access_token })).data;
assert.deepEqual([theirs.permissions.can_edit, theirs.permissions.can_delete, theirs.permissions.can_submit, theirs.permissions.can_unapprove], [false, false, false, false]);
assert.equal((await call('POST', `/api/v1/claims/${aDay.id}/unapprove`, { token: manager.access_token, body: {} })).status, 403, 'an approver cannot un-approve a day');
const off = await call('POST', `/api/v1/claims/${aDay.id}/unapprove`, { token: director.access_token, body: { note: 'On leave' } });
assert.equal(off.status, 200, JSON.stringify(off.data));
assert.equal(off.data.claim.status, 'rejected');
assert.equal(off.data.permissions.can_reapprove, true);
assert.equal((await call('POST', `/api/v1/claims/${aDay.id}/unapprove`, { token: director.access_token, body: {} })).status, 409, 'a day is un-approved once');
for (const [method, path, body] of [['PUT', '', { title: 'Mine now', amount: 9999, spent_on: aDay.spent_on }], ['POST', '/submit', undefined], ['DELETE', '', undefined]]) {
  const tried = await call(method, `/api/v1/claims/${aDay.id}${path}`, { token: paid.access_token, body });
  assert.equal(tried.status, 409, `the person cannot ${method} ${path || 'the entry'}: ${tried.status}`);
}
const allowanceMonth = await allowanceOf();
const inMonth = (list) => list.filter((d) => d.slice(0, 7) === serverToday.slice(0, 7));
assert.equal(allowanceMonth.days.length, inMonth(workdays).length);
assert.equal(allowanceMonth.paid_days, allowanceMonth.days.filter((d) => d.status !== 'rejected').length);
assert.equal((await entries()).length, workdays.length, 'an un-approved day is not added again');
const paidExport = (await call('GET', `/api/v1/months/${aDay.period}/export/${paidId}`, { token: director.access_token })).data;
assert.equal(paidExport.rows.find((r) => r.spent_on === aDay.spent_on).status, 'rejected', 'the export shows the day as rejected');
assert.ok(paidExport.rows.every((r) => r.kind === 'allowance'));
assert.equal((await call('GET', paidExport.files[1].path, { token: director.access_token })).status, 200, 'the PDF builds with allowance rows and no receipt pages');
const back = await call('POST', `/api/v1/claims/${aDay.id}/reapprove`, { token: director.access_token });
assert.equal(back.data.claim.status, 'approved');
assert.equal((await call('POST', `/api/v1/claims/${aDay.id}/reapprove`, { token: director.access_token })).status, 409);
log('An administrator un-approved one day and approved it again; the person and their approver cannot, and the day is not added twice');

// Two amounts. Every day starts at the home amount; the person says which days they were offsite, and their approver decides.
const own = (method, path, body) => call(method, path, { token: paid.access_token, body });
const ask = (day, note) => own('POST', '/api/v1/allowance/offsite', { day, note });
const myDay = async (day) => (await own('GET', `/api/v1/allowance/?period=${day.slice(0, 7)}`)).data.days.find((d) => d.day === day);
const decideDay = (token, claimId, decision, note = null) => call('POST', '/api/v1/approvals/decide', { token, body: { claim_ids: [claimId], decision, note } });
const [visit, refused, direct] = [workdays[1], workdays[2], workdays[3]];
assert.equal((await ask(visit, 'Pune client visit')).status, 409, 'with no offsite amount set, a day cannot be asked for');
const twoAmounts = await savePaid({ daily_allowance: 250, da_sundays: false, da_from: weekAgo, daily_allowance_offsite: 600 });
assert.deepEqual([twoAmounts.data.daily_allowance, twoAmounts.data.daily_allowance_offsite, twoAmounts.data.da_from], [250, 600, weekAgo], 'adding an offsite amount leaves the start date alone');
assert.equal((await ask(visit, '  ')).status, 400, 'the ask must say where they went');
assert.equal((await ask(dayBefore(serverToday, -1), 'Tomorrow')).status, 400, 'a day that has not come cannot be asked for');
const asked = await ask(visit, 'Pune client visit');
assert.equal(asked.status, 200, JSON.stringify(asked.data));
let day = asked.data.days.find((d) => d.day === visit);
assert.deepEqual([day.status, day.place, day.amount, day.offsite_status, day.offsite_amount, day.waiting_on_name], ['approved', 'home', 250, 'requested', 600, manager.user.full_name], 'until it is approved the day stays at the home amount');
assert.equal((await ask(visit, 'Again')).status, 409, 'a day is asked for once');
const waitingDay = (await call('GET', '/api/v1/approvals/', { token: manager.access_token })).data.items.find((c) => c.id === day.claim_id);
assert.deepEqual([waitingDay?.kind, waitingDay?.offsite_note, waitingDay?.offsite_amount], ['allowance', 'Pune client visit', 600], 'the ask is in the approver\'s queue');
assert.deepEqual((await decideDay(manager.access_token, day.claim_id, 'approve')).data.decided, [day.claim_id]);
day = await myDay(visit);
assert.deepEqual([day.status, day.place, day.amount, day.offsite_status], ['approved', 'offsite', 600, 'approved'], 'approved, the day takes the offsite amount');
const offsiteRow = (await call('GET', `/api/v1/months/${visit.slice(0, 7)}/export/${paidId}`, { token: director.access_token })).data.rows.find((r) => r.spent_on === visit);
assert.deepEqual([offsiteRow.title, offsiteRow.vendor, offsiteRow.amount], ['Daily allowance, offsite', 'Pune client visit', 600], 'the export names the day as offsite and says where');
log(`Asked for ${visit} as an offsite day: it stayed at 250 until the approver approved it, then became 600`);

// Refused, the day stays at the home amount and can be asked for again or the ask taken back.
day = (await ask(refused, 'Office in Noida')).data.days.find((d) => d.day === refused);
assert.deepEqual((await decideDay(manager.access_token, day.claim_id, 'reject', 'Noida is the home region')).data.decided, [day.claim_id]);
day = await myDay(refused);
assert.deepEqual([day.status, day.place, day.amount, day.offsite_status, day.offsite_reply], ['approved', 'home', 250, 'rejected', 'Noida is the home region']);
assert.equal((await ask(refused, 'It was Gurugram')).status, 200, 'a refused day can be asked for again');
assert.equal((await own('POST', '/api/v1/allowance/offsite/cancel', { day: refused })).status, 200);
day = await myDay(refused);
assert.deepEqual([day.status, day.amount, day.offsite_status], ['approved', 250, null], 'taking the ask back leaves the day as it was');
assert.equal((await call('GET', '/api/v1/approvals/', { token: manager.access_token })).data.items.some((c) => c.id === day.claim_id), false);

// A Sunday that is not paid has no entry; an external visit that day gets one once it is approved.
const sunday = lastEight.find(isSunday);
assert.equal(await myDay(sunday), undefined);
day = (await ask(sunday, 'Trade fair in Jaipur')).data.days.find((d) => d.day === sunday);
assert.deepEqual([day.status, day.place, day.amount_home], ['submitted', 'offsite', null], 'the Sunday waits for approval and is not payable yet');
await decideDay(manager.access_token, day.claim_id, 'approve');
day = await myDay(sunday);
assert.deepEqual([day.status, day.place, day.amount], ['approved', 'offsite', 600], 'approved, the Sunday is paid at the offsite amount');

// An administrator sets a day directly, either way, with no approval.
const setDay = (who, body) => call('POST', `/api/v1/admin/users/${paidId}/allowance/day`, { token: who, body });
assert.equal((await setDay(manager.access_token, { day: direct, place: 'offsite' })).status, 403, 'an approver cannot set a day directly');
const setOffsite = await setDay(director.access_token, { day: direct, place: 'offsite', note: 'Site audit' });
assert.equal(setOffsite.status, 200, JSON.stringify(setOffsite.data));
assert.deepEqual(((d) => [d.place, d.amount, d.levels])(setOffsite.data.days.find((d) => d.day === direct)), ['offsite', 600, 0]);
for (const back of [direct, visit]) {
  const home = await setDay(director.access_token, { day: back, place: 'home' });
  assert.deepEqual(((d) => [d.place, d.amount])(home.data.days.find((d) => d.day === back)), ['home', 250], 'set back to home, the day is worth the home amount again');
}
assert.equal((await setDay(director.access_token, { day: sunday, place: 'home' })).status, 200);
assert.equal(await myDay(sunday), undefined, 'an offsite Sunday set back to home has no allowance left, so it goes');
log('A refused ask leaves the day at the home amount; an unpaid Sunday is paid once approved as offsite; an administrator sets days directly');

// Sundays, the amount, and what an older copy of the app sends.
const sundaysOn = await savePaid({ daily_allowance: 250, da_sundays: true, da_from: weekAgo });
assert.equal(sundaysOn.data.da_from, serverToday, 'a change of rule applies from today unless a start date is named');
assert.equal((await entries()).length, workdays.length + (isSunday(serverToday) ? 1 : 0), 'Sundays already gone by are not added');
assert.equal((await savePaid({ daily_allowance: 250, da_sundays: true, da_from: weekAgo })).data.da_from, weekAgo, 'naming a start date reaches back');
sheet = await entries();
assert.deepEqual(sheet.map((c) => c.spent_on).sort(), lastEight, 'with Sundays paid from a week ago, every day has an entry');
const raised = await savePaid({ daily_allowance: 300, da_sundays: true, da_from: weekAgo });
assert.equal(raised.data.daily_allowance, 300);
assert.ok((await entries()).every((c) => c.amount === 250), 'days already on the sheet keep the amount they were written with');
const older = await savePaid({});
assert.deepEqual([older.data.daily_allowance, older.data.da_sundays], [300, true], 'a save that says nothing about the allowance leaves it alone');
const noMore = await savePaid({ daily_allowance: 0, is_active: false });
assert.equal(noMore.data.daily_allowance, null);
assert.equal((await entries()).length, lastEight.length, 'turning it off keeps what is on the sheet');
log('Sundays apply from today unless a start date is named; a new amount leaves earlier days alone; 0 turns it off');

// Export: one person's month and nobody else's, whatever the claims' status. There is no whole-company workbook.
const colleague = (await call('POST', '/api/v1/claims/', { token: anita.access_token, body: { title: 'Auto to the client', category_id: meals.id, amount: 120, spent_on: spentOn, submit: true } })).data;
assert.equal(colleague.claim.status, 'submitted', JSON.stringify(colleague));
assert.equal((await call('GET', `/api/v1/months/${period}/export.xlsx`, { token: director.access_token })).status, 404, 'the whole-company workbook is gone');
const exportOf = async (person) => (await call('GET', `/api/v1/months/${period}/export/${person.user.id}`, { token: director.access_token })).data;
const raviExport = await exportOf(ravi);
const raviOwn = new Set((await call('GET', `/api/v1/claims/?scope=mine&period=${period}&limit=1000`, { token: ravi.access_token })).data.items.map((c) => c.claim_no));
assert.ok(raviExport.rows.length > 0 && raviExport.rows.every((r) => raviOwn.has(r.claim_no)), 'every row of the export is the person\'s own claim');
assert.ok(!raviExport.rows.some((r) => r.claim_no === colleague.claim.claim_no), 'a colleague\'s claim is not in it');
assert.ok(Math.abs(raviExport.total - raviExport.rows.filter((r) => r.status === 'approved' || r.status === 'cleared').reduce((n, r) => n + r.amount, 0)) < 0.005, 'only approved claims count toward the total');
const anitaExport = await exportOf(anita);
const pendingRow = anitaExport.rows.find((r) => r.claim_no === colleague.claim.claim_no);
assert.equal(pendingRow?.status, 'submitted', 'a claim still awaiting approval is listed, as pending');
assert.equal(pendingRow.detail, `With ${manager.user.full_name}`);
assert.ok(anitaExport.pending >= 1 && anitaExport.total < anitaExport.rows.reduce((n, r) => n + r.amount, 0), 'and it is not in the payable total');
const managerExport = await exportOf(manager);
assert.ok(!managerExport.rows.some((r) => [claim.claim_no, colleague.claim.claim_no].includes(r.claim_no)), 'an approver\'s export has none of the claims of the people they approve');
assert.deepEqual(raviExport.files.map((f) => f.kind), ['xlsx', 'pdf']);
const sizes = [];
for (const file of [...raviExport.files, ...anitaExport.files]) {
  const got = await call('GET', file.path, { token: director.access_token });
  assert.equal(got.status, 200, `${file.name}: ${got.status}`);
  const magic = Buffer.from(got.data).subarray(0, file.kind === 'pdf' ? 4 : 2).toString('latin1');
  assert.equal(magic, file.kind === 'pdf' ? '%PDF' : 'PK', `${file.name} is a real ${file.kind}`);
  assert.ok(file.name.startsWith('Expenses-') && got.headers.get('content-disposition').includes(file.name), 'downloads under its own name');
  assert.equal((await call('GET', file.path, { token: manager.access_token })).status, 403, 'an approver cannot export');
  sizes.push(`${file.name} (${Math.round(got.data.byteLength / 1024)} KB)`);
}
await call('POST', `/api/v1/claims/${colleague.claim.id}/withdraw`, { token: anita.access_token });
assert.equal((await call('DELETE', `/api/v1/claims/${colleague.claim.id}`, { token: anita.access_token })).status, 204);
log(`Export lists only the person's own claims, pending ones included and marked: ${sizes.join(', ')}`);

// Send to accounts: a reviewer reads one person's approved claims as a table, then mails it.
const accountsPath = `/api/v1/months/${period}/accounts/${ravi.user.id}`;
const preview = await call('GET', accountsPath, { token: director.access_token });
assert.equal(preview.status, 200, JSON.stringify(preview.data));
assert.ok(preview.data.rows.some((r) => r.claim_no === claim.claim_no), 'the approved claim is in the table');
assert.ok(Math.abs(preview.data.total - preview.data.rows.reduce((n, r) => n + r.amount, 0)) < 0.005, 'the total is the sum of the rows');
assert.ok(preview.data.rows.every((r) => r.status === 'approved' || r.status === 'cleared'), 'only approved claims are listed');
assert.ok(preview.data.rows.find((r) => r.claim_no === claim.claim_no).receipts >= 1, 'the row says the claim has a receipt');
// The two files a reviewer can open before sending: the Excel summary and the PDF of claims with receipts.
assert.deepEqual(preview.data.attachments.map((a) => a.kind), ['xlsx', 'pdf']);
for (const file of preview.data.attachments) {
  const got = await call('GET', file.path, { token: director.access_token });
  assert.equal(got.status, 200, `${file.name}: ${got.status}`);
  const magic = Buffer.from(got.data).subarray(0, file.kind === 'pdf' ? 4 : 2).toString('latin1');
  assert.equal(magic, file.kind === 'pdf' ? '%PDF' : 'PK', `${file.name} is a real ${file.kind}`);
  assert.ok(got.headers.get('content-disposition').includes(file.name), 'downloads under its own name');
  assert.equal((await call('GET', file.path, { token: manager.access_token })).status, 403, 'an approver cannot open the files');
}
const noPreview = await call('GET', accountsPath, { token: manager.access_token });
assert.equal(noPreview.status, 403, 'an approver cannot send to accounts');
const reviewed = { expected_count: preview.data.claim_count, expected_total: preview.data.total };
const stale = await call('POST', accountsPath, { token: director.access_token, body: { note: null, ...reviewed, expected_count: reviewed.expected_count + 1 } });
assert.equal(stale.status, 409, JSON.stringify(stale.data));
if (preview.data.mail_ready) {
  assert.equal(stale.data.error.code, 'changed', 'a table that moved since the review is not sent');
  const noteText = `Smoke ${stamp}`;
  const sent = await call('POST', accountsPath, { token: director.access_token, body: { note: noteText, ...reviewed } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const mailpit = (process.env.SNAPCLAIM_MAILPIT ?? 'http://localhost:8025').replace(/\/$/, '');
  const found = await (await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent('to:' + sent.data.to)}`)).json();
  const mail = await (await fetch(`${mailpit}/api/v1/message/${found.messages[0].ID}`)).json();
  assert.ok(mail.Text.includes(noteText), 'the newest mail to accounts is this one');
  assert.ok(mail.Subject.includes(ravi.user.full_name), `subject names the person: ${mail.Subject}`);
  assert.ok(mail.HTML.includes('<table') && mail.HTML.includes(`#${claim.claim_no}`), 'the mail carries the table with the claim in it');
  assert.equal(mail.ReplyTo?.[0]?.Address, director.user.email, 'replies go to whoever sent it');
  assert.deepEqual(mail.Attachments.map((a) => a.FileName), preview.data.attachments.map((a) => a.name), 'the Excel summary and the receipts PDF are attached');
  assert.deepEqual(mail.Attachments.map((a) => a.ContentType), ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/pdf']);
  assert.ok(mail.Attachments.every((a) => a.Size > 2000), 'neither file is empty');
  const row = (await call('GET', `/api/v1/months/${period}`, { token: director.access_token })).data.by_employee.find((e) => e.employee_id === ravi.user.id);
  assert.ok(row.accounts_sent_at, 'the month shows it as sent');
  // The alert that went out when the claim above its limit was filed: to the super admin, and saying the person is not told.
  const alerts = await (await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`subject:"claim #${claim.claim_no} from"`)}`)).json();
  assert.ok(alerts.messages.length >= 1, 'the super admin was mailed about the claim above its limit');
  const alert = await (await fetch(`${mailpit}/api/v1/message/${alerts.messages[0].ID}`)).json();
  assert.equal(alert.To[0].Address, superAdmin.user.email);
  assert.ok(alert.Subject.startsWith('Above the limit') && alert.Text.includes('per-claim limit of 1,500') && alert.Text.includes('is not told'), alert.Text);
  log(`Sent ${ravi.user.full_name}'s ${preview.data.claim_count} approved claim(s) to ${sent.data.to} as a table, with ${mail.Attachments.map((a) => `${a.FileName} (${Math.round(a.Size / 1024)} KB)`).join(' and ')}: "${mail.Subject}"`);
} else {
  assert.ok(['mail_off', 'accounts_email_missing'].includes(stale.data.error.code), 'without mail or an accounts address, sending says so');
  log('Send to accounts previews the table and refuses to send without mail set up');
}

const close = await call('POST', `/api/v1/months/${period}/close`, { token: director.access_token, body: { note: 'Reviewed' } });
assert.equal(close.status, 200);
log(`Month closed: ${close.data.newly_cleared} newly cleared, ${close.data.cleared_total} total, ${close.data.still_pending} still pending`);

const after = await call('GET', `/api/v1/claims/${claim.id}`, { token: ravi.access_token });
assert.equal(after.data.claim.status, 'cleared');
log(`Employee now sees claim #${claim.claim_no} as cleared with ${after.data.events.length} events`);

const forbidden = await call('GET', '/api/v1/months/', { token: manager.access_token });
assert.equal(forbidden.status, 403);
log('Approver cannot reach the month list');

const audit = await call('GET', '/api/v1/audit?limit=5', { token: director.access_token });
assert.equal(audit.status, 200);
assert.ok(audit.data.total > 0 && audit.data.items[0].action, 'audit trail has entries');
log(`Audit trail: ${audit.data.total} entries, latest ${audit.data.items[0].action}`);

const noAudit = await call('GET', '/api/v1/audit', { token: manager.access_token });
assert.equal(noAudit.status, 403);
log('Approver cannot read the audit trail');

// Limits by grade and by person, on top of the company's. The one that applies is the most particular one set.
const anitaProfile = { email: anita.user.email, full_name: anita.user.full_name, role: 'employee', employee_code: anita.user.employee_code, department: anita.user.department, approver_ids: [manager.user.id] };
for (const g of (await admin('GET', '/grades')).data.items.filter((g) => g.name === 'Smoke grade')) await admin('DELETE', `/grades/${g.id}`);
await admin('PUT', `/policy?userId=${anita.user.id}`, []);
const { items: { length: forEveryone }, rules: { length: rulesBefore } } = (await admin('GET', '/policy')).data;
const grade = await admin('POST', '/grades', { name: 'Smoke grade' });
assert.equal(grade.status, 200, JSON.stringify(grade.data));
assert.equal((await admin('POST', '/grades', { name: 'smoke GRADE' })).status, 409, 'a grade name is used once');
assert.equal((await call('POST', '/api/v1/admin/grades', { token: director.access_token, body: { name: 'Mine' } })).status, 403, 'naming grades is the super admin\'s');
assert.ok((await call('GET', '/api/v1/admin/grades', { token: director.access_token })).data.items.some((g) => g.id === grade.data.id), 'an admin reads them, to place people');
const placed = await call('PUT', `/api/v1/admin/users/${anita.user.id}`, { token: director.access_token, body: { ...anitaProfile, grade_id: grade.data.id } });
assert.equal(placed.data.grade_name, 'Smoke grade', JSON.stringify(placed.data));
const gradeLimits = await admin('PUT', `/policy?gradeId=${grade.data.id}`, [{ category_id: meals.id, max_per_claim: 100 }, { category_id: null }]);
assert.equal(gradeLimits.status, 200, JSON.stringify(gradeLimits.data));
assert.equal(gradeLimits.data.items.length, forEveryone, 'saving a grade\'s limits leaves the rules for everyone alone');
assert.deepEqual(gradeLimits.data.rules.filter((r) => r.grade_id === grade.data.id).map((r) => [r.category_id, r.max_per_claim]), [[meals.id, 100]], 'a row that sets no limit is not kept');
assert.equal((await call('PUT', `/api/v1/admin/policy?gradeId=${grade.data.id}`, { token: director.access_token, body: [] })).status, 403);

const snack = await call('POST', '/api/v1/claims/', { token: anita.access_token, body: { title: 'Snacks for the stall', category_id: meals.id, amount: 150, spent_on: spentOn, submit: true } });
assert.equal(snack.status, 201, JSON.stringify(snack.data));
const snackId = snack.data.claim.id;
const seenByApprover = async () => (await call('GET', `/api/v1/claims/${snackId}`, { token: manager.access_token })).data;
assert.equal(snack.data.claim.over_limit, false);
assert.match((await seenByApprover()).claim.policy_flags.find((f) => f.code === 'over_claim_cap').message, /limit of 100 \(Meals, grade Smoke grade\)/, 'under the company limit, over the grade\'s');

// A limit set for the person comes before their grade's.
assert.equal((await admin('PUT', `/policy?userId=${anita.user.id}`, [{ category_id: meals.id, max_per_claim: 180 }])).status, 200);
await call('POST', `/api/v1/claims/${snackId}/withdraw`, { token: anita.access_token });
assert.equal((await call('POST', `/api/v1/claims/${snackId}/submit`, { token: anita.access_token })).status, 200);
assert.equal((await seenByApprover()).claim.over_limit, false, '150 is within the 180 set for this person, whatever their grade says');

// An approver's change is checked again: raised over the limit, the claim comes under the hold, and the person is still not told.
const bumped = await call('PUT', `/api/v1/claims/${snackId}`, { token: manager.access_token, body: { title: 'Snacks for the stall', category_id: meals.id, amount: 190, spent_on: spentOn } });
assert.equal(bumped.status, 200, JSON.stringify(bumped.data));
assert.equal(bumped.data.claim.over_limit, true);
assert.match(bumped.data.claim.policy_flags.find((f) => f.code === 'over_claim_cap').message, /limit of 180 \(Meals, set for this person\)/);

// The super admin may allow it before its approvers are done; after that the last approver's approval is enough.
const ahead = await call('POST', `/api/v1/claims/${snackId}/exception`, { token: superToken, body: { note: 'Stall day, agreed' } });
assert.deepEqual([ahead.data.claim.status, ahead.data.claim.exception.note], ['submitted', 'Stall day, agreed']);
const passed = await call('POST', '/api/v1/approvals/decide', { token: manager.access_token, body: { claim_ids: [snackId], decision: 'approve', note: null } });
assert.deepEqual([passed.data.decided, passed.data.forwarded], [[snackId], []]);
const hers = (await call('GET', `/api/v1/claims/${snackId}`, { token: anita.access_token })).data;
assert.equal(hers.claim.status, 'approved');
assert.ok(hers.claim.exception === null && hers.claim.policy_flags.length === 0 && !/exception_allowed|Stall day/.test(JSON.stringify(hers)), 'and the person who filed it is told nothing of the limit or the exception');

// Put back: her own limits go, she leaves the grade, and the grade goes with its limits.
assert.equal((await admin('PUT', `/policy?userId=${anita.user.id}`, [])).status, 200);
const unplaced = await admin('PUT', `/users/${anita.user.id}`, { ...anitaProfile, grade_id: '00000000-0000-0000-0000-000000000000' });
assert.equal(unplaced.data.grade_id, null);
assert.equal((await admin('DELETE', `/grades/${grade.data.id}`)).status, 204);
const policyAfter = (await admin('GET', '/policy')).data;
assert.ok(policyAfter.items.length === forEveryone && policyAfter.rules.length === rulesBefore, 'the rules are as they were before');
log('Limits by grade and by person: the grade\'s applied under the company\'s, the person\'s over the grade\'s; an approver\'s change was checked again; an exception allowed early let the claim through');

console.log('\nSmoke test passed.');
