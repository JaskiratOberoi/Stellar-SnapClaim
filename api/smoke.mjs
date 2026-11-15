#!/usr/bin/env node
// End-to-end smoke test against a dev API seeded with SNAPCLAIM_SEED_DEV=true.
//   node api/smoke.mjs http://localhost:8097
// Walks the whole flow: employee uploads a receipt and files a claim, manager
// approves, director reviews the month, downloads the Excel and closes it.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

const cats = await call('GET', '/api/v1/categories', { token: ravi.access_token });
assert.ok(cats.data.items.length >= 5, 'categories seeded');
const meals = cats.data.items.find((c) => c.code === 'meals');
log(`${cats.data.items.length} categories; meals = ${meals.id}`);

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
assert.ok(check.data.flags.some((f) => f.code === 'over_claim_cap'), 'meal over 1500 should be flagged');
log(`Policy check flags: ${check.data.flags.map((f) => f.code).join(', ')}`);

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
log(`Claim #${claim.claim_no} submitted for ${claim.amount} with ${claim.policy_flags.length} flag(s)`);

const mine = await call('GET', '/api/v1/claims/?scope=mine', { token: ravi.access_token });
assert.ok(mine.data.items.some((c) => c.id === claim.id));
log(`Employee sees ${mine.data.total} claim(s) of their own`);

const anita = await login('anita@snapclaim.local', 'Employee123!');
const peek = await call('GET', `/api/v1/claims/${claim.id}`, { token: anita.access_token });
assert.equal(peek.status, 403, 'another employee cannot read the claim');
log('Another employee is refused the claim');

const manager = await login('manager@snapclaim.local', 'Manager123!');
const queue = await call('GET', '/api/v1/approvals/', { token: manager.access_token });
assert.ok(queue.data.items.some((c) => c.id === claim.id), 'claim is in the manager queue');
log(`Manager queue: ${queue.data.total} pending, ${queue.data.flagged} flagged, total ${queue.data.total_amount}`);

const image = await call('GET', `/api/v1/receipts/${receipt.id}/image`, { token: manager.access_token });
assert.equal(image.status, 200);
log(`Manager can open the receipt image (${image.data.byteLength} bytes)`);

const decide = await call('POST', '/api/v1/approvals/decide', { token: manager.access_token, body: { claim_ids: [claim.id], decision: 'approve', note: 'OK, team lunch' } });
assert.equal(decide.status, 200);
assert.deepEqual(decide.data.decided, [claim.id]);
log('Manager approved in one tap');

const director = await login('director@snapclaim.local', 'Director123!');
const month = await call('GET', `/api/v1/months/${period}`, { token: director.access_token });
assert.equal(month.status, 200);
assert.ok(month.data.month.approved >= 1);
log(`Director month view: ${month.data.month.approved} approved, ${month.data.by_employee.length} employee(s), ${month.data.flagged.length} flagged`);

// People: an admin onboards employees and approvers; the senior roles stay with the super admin.
const stamp = Date.now().toString(36);
const newcomer = { email: `smoke-${stamp}@snapclaim.local`, full_name: 'Smoke Newcomer', role: 'employee', manager_id: manager.user.id, password: 'Welcome123!' };
const onboarded = await call('POST', '/api/v1/admin/users', { token: director.access_token, body: newcomer });
assert.equal(onboarded.status, 201, JSON.stringify(onboarded.data));
assert.equal(onboarded.data.role, 'employee');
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

const everyone = await call('GET', '/api/v1/users', { token: director.access_token });
const superAdmin = everyone.data.items.find((u) => u.role === 'super_admin');
assert.ok(superAdmin, 'a super admin exists');
const noTouch = await call('PUT', `/api/v1/admin/users/${superAdmin.id}`, { token: director.access_token, body: { email: superAdmin.email, full_name: superAdmin.full_name, role: 'super_admin', manager_id: null } });
assert.equal(noTouch.status, 403, JSON.stringify(noTouch.data));
const noReset = await call('POST', `/api/v1/admin/users/${superAdmin.id}/reset-password`, { token: director.access_token, body: { new_password: 'Nope12345!' } });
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
const superToken = (await login('admin@snapclaim.local', 'ChangeMe123!')).access_token;
const madeAdmin = await call('PUT', `/api/v1/admin/users/${onboarded.data.id}`, { token: superToken, body: { ...newcomer, role: 'admin', password: null, is_active: false } });
assert.equal(madeAdmin.status, 200, JSON.stringify(madeAdmin.data));
log('Super admin can still hand out admin and deactivate the smoke account');

const xlsx = await call('GET', `/api/v1/months/${period}/export.xlsx`, { token: director.access_token });
assert.equal(xlsx.status, 200);
assert.ok(xlsx.data.byteLength > 4000, 'workbook has content');
const out = join(tmpdir(), `snapclaim-${period}.xlsx`);
writeFileSync(out, Buffer.from(xlsx.data));
log(`Excel export ${xlsx.data.byteLength} bytes → ${out}`);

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

console.log('\nSmoke test passed.');
