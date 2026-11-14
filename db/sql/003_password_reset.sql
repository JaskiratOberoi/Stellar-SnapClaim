-- Forgot password.
-- With SMTP configured a request mails a one-time link: the row carries the
-- hash of the token, good for 30 minutes. Without it the request goes to the
-- people who manage the account instead: token_hash stays NULL, the row shows
-- as a flag on the People screen for a week, and an administrator's reset (or
-- the person signing in after all) settles it.

CREATE TABLE password_reset (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  token_hash    text UNIQUE,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  resolved_at   timestamptz,                         -- link used, superseded, or settled by an administrator
  ip            text
);
CREATE INDEX password_reset_open_idx ON password_reset(user_id, requested_at DESC) WHERE resolved_at IS NULL;
