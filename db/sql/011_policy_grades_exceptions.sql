-- Spending limits by grade and by person, on top of the company-wide and
-- per-category ones; and claims above their limit, which wait for the super
-- admin to allow them as an exception.

-- Grades: the levels people are placed in (Executive, Manager, ...). The super
-- admin names them, sets limits for each, and puts each person in one.
CREATE TABLE grade (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES company(id),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  sort_order  int NOT NULL DEFAULT 100,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX grade_name_idx ON grade(company_id, lower(name));

ALTER TABLE app_user ADD COLUMN grade_id uuid REFERENCES grade(id) ON DELETE SET NULL;

-- A rule is for everyone, for one grade, or for one person; and, within that,
-- for every category or for one. The limit that applies to a claim is the first
-- one set, looking from the most particular to the most general: the person
-- (this category, then any), their grade (this category, then any), the company
-- (this category, then any).
ALTER TABLE policy_rule DROP CONSTRAINT IF EXISTS policy_rule_company_id_category_id_key;
ALTER TABLE policy_rule
  ADD COLUMN grade_id uuid REFERENCES grade(id) ON DELETE CASCADE,
  ADD COLUMN user_id  uuid REFERENCES app_user(id) ON DELETE CASCADE,
  ADD CONSTRAINT policy_rule_one_scope CHECK (grade_id IS NULL OR user_id IS NULL);

-- The old constraint let two company-wide rows through (NULLs never collide); keep the newest of any such pair.
DELETE FROM policy_rule a USING policy_rule b
 WHERE a.company_id = b.company_id AND a.category_id IS NOT DISTINCT FROM b.category_id
   AND (a.updated_at, a.id) < (b.updated_at, b.id);

CREATE UNIQUE INDEX policy_rule_scope_idx ON policy_rule(
  company_id,
  coalesce(grade_id,    '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(user_id,     '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- A claim above its limit. The person who filed it is not told; its approvers
-- and the administrators are. After its approvers it waits for the super admin,
-- who allows it as an exception, with a reason, or rejects it.
ALTER TABLE claim
  ADD COLUMN over_limit     boolean NOT NULL DEFAULT false,
  ADD COLUMN exception_note text,
  ADD COLUMN exception_by   uuid REFERENCES app_user(id),
  ADD COLUMN exception_at   timestamptz;

-- Claims waiting right now that were flagged as above a limit fall under the new rule; what was decided before stays as it was.
UPDATE claim SET over_limit = true
 WHERE status = 'submitted' AND kind = 'expense'
   AND (policy_flags @> '[{"code":"over_claim_cap"}]'::jsonb OR policy_flags @> '[{"code":"over_month_cap"}]'::jsonb);

CREATE INDEX claim_over_limit_idx ON claim(company_id) WHERE over_limit;
