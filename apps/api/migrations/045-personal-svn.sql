CREATE TABLE personal_svn_connection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES user_acnt(acnt_idntfr) ON DELETE CASCADE,
  address text NOT NULL,
  username text NOT NULL,
  sealed_password text NOT NULL,
  UNIQUE (account_id, address, username)
);
