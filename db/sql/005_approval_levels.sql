-- Approval in levels. A person's claims pass through their approvers in order:
-- level 1, then level 2, and so on. The claim is approved when the last of them
-- approves; a rejection at any level sends it back to the employee.
-- app_user.manager_id stays as a copy of the level 1 approver.

-- Who approves a person's claims, in order.
CREATE TABLE approver_step (
  employee_id  uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  level        int  NOT NULL CHECK (level BETWEEN 1 AND 5),
  approver_id  uuid NOT NULL REFERENCES app_user(id),
  PRIMARY KEY (employee_id, level),
  UNIQUE (employee_id, approver_id),
  CHECK (approver_id <> employee_id)
);
CREATE INDEX approver_step_approver_idx ON approver_step(approver_id);

INSERT INTO approver_step(employee_id, level, approver_id)
SELECT id, 1, manager_id FROM app_user WHERE manager_id IS NOT NULL AND manager_id <> id;

-- A claim's own copy of that order, taken when it is submitted, with what each level decided.
-- The level a submitted claim is waiting at is its lowest pending row.
CREATE TABLE claim_approval (
  claim_id     uuid NOT NULL REFERENCES claim(id) ON DELETE CASCADE,
  level        int  NOT NULL,
  approver_id  uuid NOT NULL REFERENCES app_user(id),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by   uuid REFERENCES app_user(id),        -- differs from approver_id when the super admin stepped in
  decided_at   timestamptz,
  note         text,
  PRIMARY KEY (claim_id, level)
);
CREATE INDEX claim_approval_approver_idx ON claim_approval(approver_id, status);

-- Claims already waiting: level 1 is whoever approves the person today.
INSERT INTO claim_approval(claim_id, level, approver_id)
SELECT c.id, 1, e.manager_id
FROM claim c JOIN app_user e ON e.id = c.employee_id
WHERE c.status = 'submitted' AND e.manager_id IS NOT NULL AND e.manager_id <> e.id;

-- Claims already decided keep who decided them, as a single level.
INSERT INTO claim_approval(claim_id, level, approver_id, status, decided_by, decided_at, note)
SELECT c.id, 1, c.decided_by, CASE WHEN c.status = 'rejected' THEN 'rejected' ELSE 'approved' END, c.decided_by, c.decided_at, c.decision_note
FROM claim c
WHERE c.status IN ('approved', 'rejected', 'cleared') AND c.decided_by IS NOT NULL;
