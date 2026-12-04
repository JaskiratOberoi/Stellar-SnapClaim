-- Daily allowance. A person may have a fixed amount that goes on their sheet
-- every day, already approved, with no receipt. Sundays are paid only for
-- those marked so. A day can be un-approved (and approved again) by an
-- administrator; the entry stays on the sheet either way, so a day that was
-- taken off is never added back by the clock.

ALTER TABLE app_user
  ADD COLUMN daily_allowance numeric(12,2) CHECK (daily_allowance IS NULL OR daily_allowance >= 0),  -- per day; NULL or 0 = none
  ADD COLUMN da_sundays      boolean NOT NULL DEFAULT false,                                        -- paid on Sundays too
  ADD COLUMN da_from         date;                                                                  -- the first day the settings above apply to

-- 'expense' is a claim someone filed; 'allowance' is one day's daily allowance, added by the server.
ALTER TABLE claim
  ADD COLUMN kind text NOT NULL DEFAULT 'expense' CHECK (kind IN ('expense', 'allowance'));

-- One allowance entry per person per day, whatever its status.
CREATE UNIQUE INDEX claim_allowance_day_idx ON claim(employee_id, spent_on) WHERE kind = 'allowance';

-- Its own category, so sheets and the month's breakdown name it. Inactive: nobody picks it for a claim of their own.
INSERT INTO category(company_id, code, name, icon, sort_order, is_active)
SELECT id, 'allowance', 'Daily allowance', 'calendar', 95, false FROM company
ON CONFLICT (company_id, code) DO NOTHING;
