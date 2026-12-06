CREATE TABLE personal_drive_connection (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES user_acnt(acnt_idntfr) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider = 'onedrive'),
  sealed_token text NOT NULL,
  root_id text,
  root_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((root_id IS NULL) = (root_name IS NULL))
);
CREATE INDEX personal_drive_connection_owner ON personal_drive_connection(account_id, created_at);

CREATE TABLE personal_drive_oauth (
  state_hash text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES user_acnt(acnt_idntfr) ON DELETE CASCADE,
  session_hash text NOT NULL,
  verifier text NOT NULL,
  expires_at timestamptz NOT NULL
);
