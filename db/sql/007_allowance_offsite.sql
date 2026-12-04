-- Daily allowance in two amounts: one for a day at HQ or in the home region,
-- one for a day offsite or on an external visit. Every day starts at the home
-- amount. The person marks a day as offsite and says where they went; their
-- approvers approve it, level by level, and only then does the day take the
-- offsite amount. An administrator can also set a day directly.

ALTER TABLE app_user
  ADD COLUMN daily_allowance_offsite numeric(12,2) CHECK (daily_allowance_offsite IS NULL OR daily_allowance_offsite >= 0);  -- per offsite day; NULL or 0 = none

ALTER TABLE claim
  -- What an allowance entry is paid at.
  ADD COLUMN place          text NOT NULL DEFAULT 'home' CHECK (place IN ('home', 'offsite')),
  -- What the day is worth at the home amount; NULL when it has no home allowance (a Sunday that is not paid, or a person with no home amount).
  ADD COLUMN amount_home    numeric(12,2),
  -- The person's ask to have the day paid as offsite: where it stands, the amount it would be, where they went, and what the approver said if it was refused.
  ADD COLUMN offsite_status text CHECK (offsite_status IN ('requested', 'approved', 'rejected')),
  ADD COLUMN offsite_amount numeric(12,2),
  ADD COLUMN offsite_note   text,
  ADD COLUMN offsite_reply  text;

UPDATE claim SET amount_home = amount WHERE kind = 'allowance';
