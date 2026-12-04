-- Comments on a claim, and a fuller record of what happened to it.

-- A conversation about a claim between whoever filed it and whoever looks at
-- it: approvers, administrators. A comment is about the expense as a whole or
-- about one of its receipts, and may answer an earlier comment. Comments are
-- never edited or deleted, so the record stays whole.
CREATE TABLE claim_comment (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id    uuid NOT NULL REFERENCES claim(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES app_user(id),
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  receipt_id  uuid REFERENCES receipt(id) ON DELETE SET NULL,          -- the slip it is about; NULL = the expense itself
  parent_id   uuid REFERENCES claim_comment(id) ON DELETE CASCADE,     -- the comment it answers; replies are one level deep
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX claim_comment_claim_idx ON claim_comment(claim_id, created_at);

-- When each person last looked at a claim's comments, so the lists can say "1 new".
CREATE TABLE claim_comment_seen (
  claim_id  uuid NOT NULL REFERENCES claim(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  seen_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (claim_id, user_id)
);

-- The claim's own history gains what exactly changed (field by field, before and after) and where the action came from.
ALTER TABLE claim_event
  ADD COLUMN details jsonb NOT NULL DEFAULT '{}'::jsonb,   -- e.g. {"changes": [{"field": "amount", "label": "Amount", "from": "1800.00", "to": "1750.00"}]}
  ADD COLUMN ip      text;
