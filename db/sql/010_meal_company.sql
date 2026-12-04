-- Who a meal was with. A claim in the Meals category can be marked as a team
-- meal, which must name at least one other employee who was there, or as a
-- client meal, which must give the number of client guests, their names, or both.

ALTER TABLE claim
  ADD COLUMN meal_kind   text CHECK (meal_kind IN ('team', 'client')),            -- NULL: a meal of one's own
  ADD COLUMN meal_people jsonb NOT NULL DEFAULT '[]'::jsonb,                      -- [{"id": "<app_user id or null>", "name": "..."}]: colleagues at a team meal, guests at a client meal
  ADD COLUMN meal_pax    int CHECK (meal_pax IS NULL OR meal_pax BETWEEN 1 AND 500);  -- client guests, when counted rather than named
