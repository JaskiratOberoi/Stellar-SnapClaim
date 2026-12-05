# Stellar SnapClaim

**Snap the bill. Clear the claim.** Employee expense claims for Stellar Infomatica: instant receipt capture to verified reimbursement in minutes, not weeks.

- **Snap & Extract** – photograph a receipt and the vendor, date, total, tax, bill number and line items are read off it, with a suggested category. The reading happens on the server itself with an open OCR engine: no key, no outside service, no cost per receipt. With it switched off the form is simply filled by hand. The camera is a phone thing: on a phone the Snap button opens the camera app; on a computer the form offers Photo and File and says how to put SnapClaim on a phone to snap bills there.
- **Auto-Verification** – every claim is checked live against the company spending policy (per-claim and per-month caps, receipt-required threshold, submission window, duplicates). Blocking flags stop submission; warnings travel with the claim so the manager sees why.
- **Approval in levels** – each person has their approvers in order (set under People). A claim goes to level 1, then level 2, and so on, and is approved once the last one approves; a rejection at any level sends it back. Approvers see the claims waiting at their level on phone or web and approve or reject in batches.
- **Read the receipt, talk about the claim** – the receipt sits large on the claim and magnifies under the pointer (or a tap) so an approver can read the print without opening it; any receipt can be downloaded. Whoever filed a claim and whoever reviews it can comment on the expense or on one receipt and reply to each other. A meal can be marked as a team meal (naming at least one other employee) or a client meal (the number of guests, their names, or both).
- **Audit trail** – every sign-in and sign-out, claim, edit (field by field, from what to what), comment, decision, download and settings change, with who, when, the address and the device. Admins filter it by kind, word and dates and export it to Excel.
- **Month-end review** – admins get the month's roll-up by employee and category, a flagged-claims list, an export of any one person's claims (Excel and a PDF with receipts), Send to accounts, and a Close month action that clears approved claims.

Direct payout / payroll sync is deliberately **not** built yet.

## Layout

```
api/     .NET 9 minimal API (Dapper + Npgsql), Dockerfile, dev.sh dev loop, smoke.mjs
db/      sql/ migrations applied at API start, seed/ dev company + policy
app/     Expo SDK 58 app (expo-router) for Android, iPhone and web
         src/motion/ is the motion layer: each piece has a .web.tsx (GSAP + CSS transitions)
         and a native file (Reanimated); screens import the name and Metro picks the platform
         src/constants/theme.ts is the one light world: cream ground, beige surfaces, plum
         accent, Instrument Serif for display (loaded at startup), tracked caps for labels
deploy/  docker-compose (db + api + static web), .env.example, Caddyfile.example
```

## Roles

| Role | Can |
| --- | --- |
| employee | file claims, withdraw one before it is decided; no edits after submission |
| approver | + approve, reject and edit submitted claims waiting at their level |
| admin | + see every claim in the company, month-end review, per-person export, close month, audit trail |
| super_admin | + step in at any approval level, people and their approvers (onboard/offboard), categories, policy |

**Approval levels.** `approver_step` holds each person's approvers in order (up to five; `app_user.manager_id` stays as a copy of the first). On submit a claim takes its own copy of that order in `claim_approval`; the level it waits at is its lowest pending row. An approval moves it on, or approves it when that was the last level; if the approver's own level comes next, the one approval covers both. The super admin may decide at someone else's level, and the level records both names. A claim with no approvers waits for a super admin, and is refused at submit if there is no other one. Changing a person's approvers moves their waiting claims onto the new order: levels already approved stand, the rest are whoever in the new order has not approved yet, and a claim left needing nobody is approved. Deactivating an approver, or making them an employee, takes them out of everyone's order the same way. The logic is in `api/src/SnapClaim.Api/Services/Approvals.cs`.

## Run locally (no .NET SDK needed, Docker only)

```bash
api/dev.sh up        # postgres + sdk containers
api/dev.sh restart   # build + start the API on http://localhost:8097 (seeds a dev company)
api/dev.sh smoke     # end-to-end check: employee → manager (level 1) → director (level 2)
```

Dev sign-ins (seeded when `SNAPCLAIM_SEED_DEV=true`): `admin@snapclaim.local / ChangeMe123!` (super admin), `director@snapclaim.local / Director123!` (admin), `manager@snapclaim.local / Manager123!` (approver), `ravi@snapclaim.local` and `anita@snapclaim.local / Employee123!`.

Snap & Extract runs on the box (`ocr/`, free and offline); `api/dev.sh up` builds and starts it alongside the dev API. After changing `ocr/`, rebuild the dev image by hand: `docker build -t snapclaim-ocr:dev ocr`, then remove the `snapclaim-ocr-dev` container and run `api/dev.sh up`.

**How a receipt is read.** `ocr/main.py` is a small service around PaddleOCR's PP-OCRv6 models, run through RapidOCR and ONNX Runtime on the CPU (about 2 to 4 seconds a receipt on four threads, 350 MB of memory; `OCR_THREADS` sets the threads). The models are downloaded once while the image is built and nothing is fetched at run time. A photo goes through three steps. First the receipt is found: a quick detection pass locates every piece of print, the photo is turned upright (a quarter turn if it lies on its side, half a turn if it reads better that way, then by the print's own tilt), and it is cut down to the column where print is densest, which leaves out a notepad or menu lying beside the receipt. Then it is read at a size where the letters are about 50 px tall, with the small models; rows read with less than 93% confidence get a second reading from the medium model. Last, the pieces are joined into rows left to right, following each row's slope so curled paper does not split a label from its amount. `ReceiptParser.cs` turns the rows into fields: the total from the strongest "total"-like row; tax as the taxes printed above the total (CGST and SGST parts, plus VAT or a service charge, never the summary table repeated below); the date from a row that says so, never from a registration line such as "GST ... Dt: 01 Jul 2017"; the vendor from the top, by the height of the letters; the items from the rows between the table's heading and the first sum, including the supermarket layout where a name is followed by rows of figures. A payment app's screenshot gives who was paid. On the five real receipts this was tuned against, every field reads right (30 of 30, against 19 of 30 with the engine before it); expect less on layouts it has not seen, which is why the form always shows the values for the person to check.

App:

```bash
cd app && npm install
npm run web          # http://localhost:8081, talks to the API at :8097 by default
npm run typecheck && npm run lint
```

Set `EXPO_PUBLIC_API_URL` to point the app elsewhere.

Phones need a development build (camera, secure store). The project is linked to EAS as `@jaskiratoberoi/snapclaim`; `npm run eas:dev` builds an installable Android APK in the cloud. Install it, run `npm start` on the PC, and open the project from the dev launcher. Without `EXPO_PUBLIC_API_URL` the phone talks to the API on the machine running Metro (port 8097), so start the API first and keep the phone on the same network. If Metro advertises the wrong adapter (VPN, WSL, Hyper-V), run `npx expo start --host lan` with `REACT_NATIVE_PACKAGER_HOSTNAME=<your LAN IP>`.

## Deploy

```bash
cp deploy/.env.example deploy/.env   # fill in
docker compose -f deploy/docker-compose.yml up -d --build
```

The API listens on `127.0.0.1:${SNAPCLAIM_API_PORT}` and the static web build on `127.0.0.1:${SNAPCLAIM_WEB_PORT}`. The web container's nginx proxies `/api` and `/health` to the API, so one hostname serves both and `SNAPCLAIM_PUBLIC_API_URL` is simply the site's own origin. Put Caddy or a Cloudflare tunnel in front of the web port. Migrations run at API start; the first start creates the company and the admin from `SNAPCLAIM_BOOTSTRAP_*`.

Production on this server: **https://expense.genomicslab.in** — compose project `snapclaim`, web on `127.0.0.1:3181`, API on `127.0.0.1:3180` (3170/3171 belong to another app), published through the `telo` cloudflared tunnel (`~/.cloudflared/config.yml`; a new hostname needs an elevated restart of the Cloudflared service). Secrets live in `deploy/.env` on the server only. Redeploy after a pull with the same `docker compose ... up -d --build`.

**Forgot password.** The sign-in screen has a "Forgot password?" link. With `SNAPCLAIM_SMTP_*` set in `deploy/.env` (see `.env.example`; the link uses `SNAPCLAIM_PUBLIC_URL`, or `SNAPCLAIM_PUBLIC_API_URL` when that is unset) it mails a one-time link, good for 30 minutes, that opens `/reset-password`. Without SMTP the request becomes a flag on the People screen for whoever may reset that person's password; a lone super admin then has nobody to ask, so set SMTP up. The answer is the same whether or not the address has an account. In dev, mail lands in Mailpit at http://localhost:8025.

**Send to accounts.** On Month-end review each person's row has a "Send to accounts" button (admins and super admins). It opens a review sheet with that person's approved and cleared claims for the month as a table; sending mails the same table to `SNAPCLAIM_ACCOUNTS_EMAIL` through the SMTP settings above, with Reply-To set to whoever sent it. Two files go with it, and both can be downloaded from the sheet first: an Excel summary (date, expense, type, amount, receipt attached Y/N) and a PDF with a cover table and then one page per receipt, the claim's details on top and the receipt below (`AccountsFiles.cs`; PDFsharp 6.2.x, the last MIT release, with SkiaSharp turning photos upright and shrinking them so the mail stays small; fonts are embedded from `api/src/SnapClaim.Api/Fonts`). Claims still awaiting approval are left out and the mail says so. Each send is recorded (`accounts_dispatch`, and the audit trail), so the row shows when it was sent and whether the approved total changed afterwards. If the claims move between the review and the send, nothing is mailed and the sheet reloads.

**Claims that need no approval.** A person can be marked so under People (`app_user.auto_approve`; only a super admin can switch it, and the first super admin has it from the start, since nobody is above them). Their claim is approved the moment it is submitted, and a day they mark as offsite takes the offsite amount at once; no approver is asked and nothing reaches an approvals queue. The policy check still applies, so a claim it blocks is still blocked, and one above a spending limit waits for the super admin like anybody's. Nobody's name stands as approver; the sheets say "Approved automatically". Switching it on also approves whatever of theirs is waiting, and the API settles any such leftovers when it starts (`Approvals.ApproveAutomatically`).

**Daily allowance.** Under People a person can be given an amount per day, a start date, and whether Sundays are paid (`app_user.daily_allowance`, `da_from`, `da_sundays`). `AllowanceClock` runs `Allowances.Fill` every ten minutes: for each active person with an allowance it adds one entry for every day from their start date to today, skipping Sundays unless theirs are paid. An entry is a claim with `kind = 'allowance'`, already approved, in the "Daily allowance" category; a unique index allows one per person per day, so a day is written once and never rewritten. A change of amount or of the Sunday rule applies from today unless the save names another start date (at most 62 days back), and days already on the sheet keep their amount. An admin or the super admin can un-approve a day (`claims/{id}/unapprove`) and approve it again (`…/reapprove`), from the calendar under People or from the entry itself; an un-approved day stays on the sheet as rejected, so it is not paid and not added again. Nobody edits, submits or deletes an entry. Allowance stays out of the monthly cap and the duplicate check, needs no receipt, and has no page of its own in the PDF.

**Home and offsite amounts.** The allowance has two amounts: `daily_allowance` for a day at HQ or in the home region, which is what the clock adds, and `daily_allowance_offsite` for a day offsite or on an external visit. Every day starts at the home amount (`claim.place = 'home'`). In their own calendar on the home screen a person picks a day, says where they went, and asks for the offsite amount (`POST allowance/offsite`); the day keeps its home amount and status while `offsite_status = 'requested'`, and the ask goes through their approvers in the ordinary approvals queue, level by level. Approved for good, the day becomes `place = 'offsite'` at the offsite amount (`Allowances.GrantSql`, shared with a change of approvers that leaves nobody to ask); refused, it stays as it was, with the approver's reason in `offsite_reply`, and can be asked for again. A day with no entry of its own (a Sunday that is not paid, or a person with no home amount) can be asked for too: it gets an entry that is not payable until approved (`amount_home` is null). The person can take an ask back before it is decided. An admin or the super admin can set a day to offsite or back to home directly from the calendar under People (`POST admin/users/{id}/allowance/day`). Days can be marked back to the person's start date, at most 62 days. In the sheets an offsite day reads "Daily allowance, offsite" with where the person went.

**Export.** Each row also has an "Export" button: one person's month and nobody else's. It lists every claim that person submitted, each marked approved, pending or rejected with who stands behind that, and downloads the same list as an Excel sheet and as a PDF with a page per receipt. Only approved claims count toward the payable total. There is no whole-company workbook. The two files come from the same builders as the ones mailed to accounts (`AccountsSummary.Load(..., everything: true)`).

**Updates and the changelog.** The web build registers a service worker stamped at image build time. After a redeploy, open copies of the app show an update dialog listing what changed, read from `app/public/changelog.json`. Add an entry at the top of that file with every deploy people will notice; a deploy without one shows "Fixes and small improvements".

## API sketch

All under `/api/v1`, JSON snake_case, bearer JWT (access 30 min, refresh rotated).

**Limits, and claims above them.** A rule of the spending policy (`policy_rule`) is for everyone, for one grade (`grade`, named by the super admin; `app_user.grade_id` places a person in one) or for one person, and within that for every category or for one. Only the rules for everyone carry the receipt threshold and the submission window; a grade's or a person's rule is the two limits. The limit that applies to a claim is the first one set, from the most particular outward: the person's (this category, then any), their grade's, the company's (`PolicyEngine.Evaluate`). A claim above a limit is still submitted, with `claim.over_limit` set. Its approvers and the administrators see the flag and the limit; the person who filed it does not: their own claims, the live check and the claim's history come without it (`ClaimEndpoints.Veiled`, `PolicyEngine.Veil`), and `GET policy` sends the limits themselves only to a super admin. The claim goes through its approvers as usual; when the last has approved it, it stays submitted with no level left, which is how a claim waits for the super admin. They allow it as an exception, with a reason (`claims/{id}/exception`, or by approving it with that reason when theirs is the last approval), or reject it; the reason is kept in `claim.exception_note` and the audit trail, away from the notes the person reads. The super admins are mailed when such a claim is filed (`ClaimEndpoints.TellSuperAdmins`), and `approvals/over-limit` lists those waiting, allowed and rejected. An approver's edit of a submitted claim is checked against the limits again; raising the amount drops an exception already allowed. A super admin's own claims are flagged but not held, since nobody is above them.

- `auth/login|refresh|logout|logout-all|me|change-password`
- `categories`, `policy`, `policy/check`
- `receipts` (multipart `file`) · `receipts/base64` · `receipts/{id}` · `receipts/{id}/image` · `receipts/{id}/extract`
- `claims?scope=mine|team|all&status=&period=` · `claims/{id}` · `claims/{id}/submit|withdraw` · `claims/{id}/unapprove|reapprove` (a day's allowance)
- `claims/{id}/comments` (POST: `body`, optional `receipt_id` or `parent_id` for a reply) · `receipts/{id}/download` · `colleagues` (names to pick for a team meal)
- `approvals` · `approvals/decide` · `approvals/over-limit?state=waiting|allowed|rejected` (super admin) · `claims/{id}/exception` (POST `note`, super admin)
- `months` · `months/{period}` · `months/{period}/close`
- `months/{period}/export/{employee}` (one person's submitted claims, each with its status) · `…/summary.xlsx` · `…/receipts.pdf`
- `months/{period}/accounts/{employee}` (GET preview, POST send) · `…/summary.xlsx` · `…/receipts.pdf`
- `allowance?period=` (my month) · `allowance/offsite` · `allowance/offsite/cancel`
- `audit?prefix=&q=&from=&to=` · `audit/export.xlsx` (same filters)
- `users` · `admin/users` · `admin/users/{id}/allowance?period=` · `admin/users/{id}/allowance/day` · `admin/categories` · `admin/policy` (GET everything; PUT replaces one scope: everyone, `?gradeId=` or `?userId=`) · `admin/grades`
