export type Role = 'super_admin' | 'admin' | 'approver' | 'employee';

/** What the caller may do with one claim, decided by the API. */
export type ClaimPermissions = { can_edit: boolean; can_submit: boolean; can_withdraw: boolean; can_delete: boolean; can_decide: boolean };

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
  manager_id?: string | null;
  manager_name?: string | null;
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

export type PolicyRule = {
  id?: string;
  category_id: string | null;
  category_code?: string | null;
  category_name?: string | null;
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
  submitted_at: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string | null;
  cleared_at: string | null;
  receipt_count: number;
  created_at: string;
  updated_at: string;
};

export type ClaimLine = { id?: string; description: string; quantity: number | null; unit_price: number | null; amount: number };
export type ClaimEvent = { id: string; action: string; note: string | null; actor_name: string | null; created_at: string };

export type ClaimDetail = { claim: Claim; lines: ClaimLine[]; receipts: Receipt[]; events: ClaimEvent[]; permissions: ClaimPermissions };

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
  employee: { id: string; full_name: string; employee_code: string | null; department: string | null; manager_name: string | null };
  currency: string;
  rows: { claim_no: number; spent_on: string; title: string; vendor: string | null; category: string; status: ClaimStatus; amount: number; approved_by: string | null; receipts: number }[];
  /** The files that go with the mail; each path can be downloaded to look at first. */
  attachments: { kind: 'xlsx' | 'pdf'; name: string; path: string }[];
  claim_count: number;
  total: number;
  pending: number;
  pending_amount: number;
  rejected: number;
  last_sent: { sent_at: string; sent_by_name: string | null; to_email: string; claim_count: number; total_amount: number } | null;
};

export type ApprovalQueue ={ items: Claim[]; total: number; total_amount: number; flagged: number };
