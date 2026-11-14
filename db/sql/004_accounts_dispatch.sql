-- Send to accounts.
-- At month-end a reviewer mails one person's approved claims to the accounts
-- mailbox as a table. Each send leaves a row here: who sent it, where to and
-- what it carried, so the month-end screen can say "sent" and a second send
-- is a choice rather than an accident.

CREATE TABLE accounts_dispatch (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES company(id),
  employee_id   uuid NOT NULL REFERENCES app_user(id),
  period        char(7) NOT NULL,
  sent_by       uuid NOT NULL REFERENCES app_user(id),
  sent_at       timestamptz NOT NULL DEFAULT now(),
  to_email      text NOT NULL,
  claim_count   int NOT NULL,
  total_amount  numeric(14,2) NOT NULL,
  note          text
);
CREATE INDEX accounts_dispatch_idx ON accounts_dispatch(company_id, period, employee_id, sent_at DESC);
