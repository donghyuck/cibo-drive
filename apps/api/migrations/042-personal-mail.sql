CREATE TABLE personal_mail_connection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES user_acnt(acnt_idntfr) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('naver','bizbee')),
  address text NOT NULL,
  sealed_password text NOT NULL,
  mcp_enabled boolean NOT NULL DEFAULT false,
  UNIQUE (account_id, provider, address)
);
