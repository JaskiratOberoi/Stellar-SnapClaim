-- Claims that need no approval. A person marked so has their claims approved
-- the moment they are submitted, with no approver; the policy check still
-- applies. Only a super admin can set it, under People.

ALTER TABLE app_user
  ADD COLUMN auto_approve boolean NOT NULL DEFAULT false;

-- The super admin has nobody above them to approve their claims, so theirs are
-- approved automatically. Claims of theirs that are already waiting are settled
-- by the API when it starts (Approvals.ApproveAutomatically).
UPDATE app_user SET auto_approve = true WHERE role = 'super_admin' AND is_active;
