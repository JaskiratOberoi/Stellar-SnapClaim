export type Role = 'super_admin' | 'admin' | 'approver' | 'employee';

/** What the caller may do with one claim, decided by the API. */
export type ClaimPermissions = {
  can_edit: boolean;
  can_submit: boolean;
  can_withdraw: boolean;
  can_delete: boolean;
  can_decide: boolean;
  /** A claim above its limit: the super admin may allow it as an exception, with a reason. */
  can_allow_exception?: boolean;
  /** The reader's approval would be the last one a claim above its limit needs, so approving it is allowing it: it needs the reason. */
  approve_needs_reason?: boolean;
  /** A day's daily allowance only: an administrator may take it off the payable total, or put it back. */
  can_unapprove?: boolean;
  can_reapprove?: boolean;
  /** Anyone who can see the claim can comment on it, unless it is a day's allowance. */
  can_comment?: boolean;
};

export type AuditEntry = {
  id: number;
  actor_id: string | null;
  actor_name: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  summary: string;
  details: Record<string, unknown>;
  ip: string | null;
  /** The browser or phone the action came from, as it named itself. */
  user_agent?: string | null;
  created_at: string;
};
export type ClaimStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'cleared';

export type User = {
  id: string;
  email: string;
  full_name: string;
  employee_code?: string | null;
  department?: string | null;
  role: Role;
  /** The first approver; kept for older data. */
  manager_id?: string | null;
  manager_name?: string | null;
  /** Who approves this person's claims, in order. A claim is approved once each of them has approved it. */
  approvers?: { id: string; full_name: string }[];
  /** Their claims need no approval: each is approved the moment it is submitted. Only a super admin sets this. */
  auto_approve?: boolean;
  /** The grade the person is placed in, if any; a grade may carry spending limits of its own. */
  grade_id?: string | null;
  grade_name?: string | null;
  /** The daily allowance, if the person has one: the amount for a day at HQ or in the home region, the amount for a day offsite, whether Sundays are paid, and the first day it applies to (YYYY-MM-DD). */
  daily_allowance?: number | null;
  daily_allowance_offsite?: number | null;
  da_sundays?: boolean;
  da_from?: string | null;
  is_active: boolean;
  capabilities: string[];
  /** Set for administrators only: when this person asked for a new password, while that request is open. */
  reset_requested_at?: string | null;
};

export type Company = { id: string; name: string; currency: string; timezone: string };

export type Session = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: User;
  company: Company;
};

export type Category = { id: string; code: string; name: string; icon: string; sort_order: number; is_active: boolean };

/** A level people are placed in (Executive, Manager), which may carry spending limits of its own. people counts the active people in it. */
export type Grade = { id: string; name: string; sort_order: number; people: number };

/**
 * One rule of the spending policy. With neither a grade nor a person it is for
 * everyone; a grade's or a person's rule carries only the two limits. The limit
 * that applies to a claim is the most particular one set: the person's, then
 * their grade's, then the company's; and within each, the category's before
 * the general one.
 */
export type PolicyRule = {
  id?: string;
  category_id: string | null;
  category_code?: string | null;
  category_name?: string | null;
  grade_id?: string | null;
  grade_name?: string | null;
  user_id?: string | null;
  user_name?: string | null;
  max_per_claim: number | null;
  max_per_month: number | null;
  receipt_required_above: number;
  max_days_to_submit: number | null;
  notes?: string | null;
};

export type PolicyFlag = { code: string; message: string; severity: 'warn' | 'block' };

export type Extraction = {
  is_receipt: boolean;
  vendor: string | null;
  spent_on: string | null;
  currency: string | null;
  total: number | null;
  tax: number | null;
  category: string | null;
  invoice_no: string | null;
  lines: { description: string; quantity: number | null; unit_price: number | null; amount: number | null }[];
  confidence: 'high' | 'medium' | 'low';
  notes: string | null;
};

export type Receipt = {
  id: string;
  claim_id: string | null;
  content_type: string;
  byte_size: number;
  extraction_status: 'pending' | 'done' | 'failed' | 'skipped';
  extraction?: Extraction | null;
  extraction_error?: string | null;
  extraction_model?: string | null;
  created_at: string;
};

export type Claim = {
  id: string;
  claim_no: number;
  /** 'allowance' is one day's daily allowance: the server adds it already approved, and nobody edits it. */
  kind?: 'expense' | 'allowance';
  /** An allowance day only: what it is paid at, and the person's ask to have it paid as offsite (where it stands, the amount, where they went, the approver's reason if refused). */
  place?: 'home' | 'offsite';
  amount_home?: number | null;
  offsite_status?: 'requested' | 'approved' | 'rejected' | null;
  offsite_amount?: number | null;
  offsite_note?: string | null;
  offsite_reply?: string | null;
  employee: { id: string; full_name: string; employee_code?: string | null; department?: string | null };
  title: string;
  category: { id: string; code: string; name: string } | null;
  vendor: string | null;
  spent_on: string;
  period: string;
  currency: string;
  amount: number;
  tax_amount: number;
  notes: string | null;
  status: ClaimStatus;
  policy_flags: PolicyFlag[];
  /**
   * Above a spending limit: after its approvers it waits for the super admin,
   * who allows it as an exception or rejects it. Sent to the claim's approvers
   * and the administrators; the person who filed it gets false, and none of
   * the limit flags.
   */
  over_limit?: boolean;
  /** The super admin allowed it above its limit: why, who, and when. Never sent to the person who filed it. */
  exception?: { note: string; by_name: string | null; at: string } | null;
  submitted_at: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string | null;
  cleared_at: string | null;
  receipt_count: number;
  /** How many approvers the claim passes through; 0 when it has none and waits for a super admin. */
  approval_levels: number;
  /** While submitted: the level it is waiting at and whose that is. Null once decided. */
  waiting_level: number | null;
  waiting_on_id: string | null;
  waiting_on_name: string | null;
  /** How many comments the claim has, and how many of them the reader has not seen yet. */
  comments?: number;
  unread_comments?: number;
  /** A meal only: who it was shared with. Null when it was just the claimant. */
  meal?: Meal | null;
  created_at: string;
  updated_at: string;
};

/** The super admin's list of claims above their limits, in one state; the counts are of all three. ready: waiting, and done with their approvers. */
export type OverLimitPage = { items: Claim[]; waiting: number; ready: number; allowed: number; rejected: number; total_amount: number };

/** A team meal names the colleagues who were there; a client meal gives the number of guests, their names, or both. */
export type MealPerson = { id: string | null; name: string };
export type Meal = { kind: 'team' | 'client'; people: MealPerson[]; pax: number | null; words: string };

/** A colleague to pick for a team meal. */
export type Colleague = { id: string; full_name: string; department?: string | null };

/** One comment on a claim. A reply carries the id of the comment it answers; receipt_id says which receipt it is about, if any. */
export type ClaimComment = {
  id: string;
  author_id: string;
  author_name: string;
  author_tag: 'submitter' | 'approver' | 'admin' | 'viewer';
  mine: boolean;
  body: string;
  receipt_id: string | null;
  parent_id: string | null;
  created_at: string;
  /** Written by someone else since the reader last opened the claim. */
  is_new: boolean;
};

/** One field an edit changed, in words: "Vendor", from "Saravana Bhavan" to "Saravana Bhavan, CP". */
export type FieldChange = { field: string; label: string; from: string | null; to: string | null };

/** One level of a claim's approval. decided_by_name is set only when someone else (the super admin) decided it for the approver. */
export type ApprovalStep = {
  level: number;
  approver_id: string;
  approver_name: string;
  status: 'pending' | 'approved' | 'rejected';
  decided_by_name: string | null;
  decided_at: string | null;
  note: string | null;
};

export type ClaimLine = { id?: string; description: string; quantity: number | null; unit_price: number | null; amount: number };
export type ClaimEvent = {
    id: string;
    action: string;
    note: string | null;
    actor_name: string | null;
    created_at: string;
    details?: { changes?: FieldChange[] } | null;
    /** Where it was done from; sent only to administrators. */
    ip?: string | null;
};

export type ClaimDetail = { claim: Claim; lines: ClaimLine[]; receipts: Receipt[]; approvals: ApprovalStep[]; events: ClaimEvent[]; comments?: ClaimComment[]; permissions: ClaimPermissions };

export type ClaimInput = {
  title: string;
  category_id: string | null;
  vendor: string | null;
  spent_on: string;
  currency?: string | null;
  amount: number;
  tax_amount: number;
  notes: string | null;
  lines: { description: string; quantity: number | null; unit_price: number | null; amount: number }[];
  receipt_ids: string[];
  submit: boolean;
  meal_kind?: 'team' | 'client' | null;
  meal_people?: { id?: string | null; name?: string | null }[];
  meal_pax?: number | null;
};

export type MonthSummary = {
  period: string;
  claims: number;
  submitted: number;
  approved: number;
  rejected: number;
  cleared: number;
  approved_amount: number;
  cleared_amount: number;
  pending_amount: number;
  closed_at: string | null;
  closed_by_name: string | null;
};

export type MonthDetail = {
  month: MonthSummary;
  by_employee: {
    employee_id: string;
    full_name: string;
    employee_code: string | null;
    department: string | null;
    manager_name: string | null;
    /** "Priya Approver, then Meera Admin"; null when nobody is set. */
    approver_names: string | null;
    claims: number;
    pending: number;
    /** Approved or cleared claims: what a summary for accounts would list. */
    payable: number;
    approved_amount: number;
    pending_amount: number;
    rejected_amount: number;
    /** When this person's month last went to accounts, and the total it carried. */
    accounts_sent_at: string | null;
    accounts_sent_total: number | null;
  }[];
  by_category: { category: string; claims: number; approved_amount: number; pending_amount: number }[];
  flagged: Claim[];
};

/** One person's approved claims for a month, as they will be mailed to accounts. */
export type AccountsSummary = {
  period: string;
  /** The accounts mailbox; null when the server has none set. */
  to: string | null;
  /** False when the server cannot send mail or has no accounts address. */
  mail_ready: boolean;
  subject: string;
  employee: { id: string; full_name: string; employee_code: string | null; department: string | null; approvers: string | null };
  currency: string;
  rows: { claim_no: number; kind?: 'expense' | 'allowance'; spent_on: string; title: string; vendor: string | null; category: string; status: ClaimStatus; amount: number; approved_by: string | null; receipts: number }[];
  /** The files that go with the mail; each path can be downloaded to look at first. */
  attachments: MonthFile[];
  claim_count: number;
  total: number;
  pending: number;
  pending_amount: number;
  rejected: number;
  last_sent: { sent_at: string; sent_by_name: string | null; to_email: string; claim_count: number; total_amount: number } | null;
};

/** One day's allowance entry. amount_home is null when the day has no home allowance (a Sunday that is not paid). */
export type AllowanceDay = {
  day: string;
  claim_id: string;
  status: ClaimStatus;
  place: 'home' | 'offsite';
  amount: number;
  amount_home: number | null;
  offsite_status: 'requested' | 'approved' | 'rejected' | null;
  offsite_amount: number | null;
  offsite_note: string | null;
  offsite_reply: string | null;
  /** While an ask for offsite is with the approvers: how many there are, and whose level it is at. */
  levels: number;
  waiting_level: number | null;
  waiting_on_name: string | null;
};

/** One person's daily allowance for a month: their settings, and each day that has an entry. */
export type AllowanceMonth = {
  period: string;
  /** Today by the company's clock, YYYY-MM-DD. */
  today: string;
  daily_allowance: number | null;
  daily_allowance_offsite: number | null;
  da_sundays: boolean;
  da_from: string | null;
  /** An administrator: may un-approve a day, approve it again, or set where it is paid at. */
  can_rule: boolean;
  /** The person themself: may ask for a day to be paid as offsite, no further back than earliest. */
  can_ask: boolean;
  earliest: string;
  days: AllowanceDay[];
  paid_days: number;
  paid_total: number;
  offsite_days: number;
};

/** A file a reviewer can download: an Excel sheet or a PDF. */
export type MonthFile = { kind: 'xlsx' | 'pdf'; name: string; path: string };

/** One person's month for export: every claim they submitted, each with where it stands. Only approved claims count toward the total. */
export type PersonExport = {
  period: string;
  employee: { id: string; full_name: string; employee_code: string | null; department: string | null; approvers: string | null };
  currency: string;
  /** detail: who approved it, who it is waiting on, or who rejected it and why. */
  rows: { claim_no: number; kind?: 'expense' | 'allowance'; spent_on: string; title: string; vendor: string | null; category: string; status: ClaimStatus; detail: string; amount: number; receipts: number }[];
  files: MonthFile[];
  claim_count: number;
  payable_count: number;
  total: number;
  pending: number;
  pending_amount: number;
  rejected: number;
  rejected_amount: number;
};

/** items: claims the caller may decide. total, total_amount and flagged count those at their own level; elsewhere counts the rest, which only a super admin gets. */
export type ApprovalQueue = { items: Claim[]; total: number; total_amount: number; flagged: number; elsewhere: number };
