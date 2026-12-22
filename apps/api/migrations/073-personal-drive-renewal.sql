ALTER TABLE personal_drive_connection
  ADD COLUMN provider_identity_hash text,
  ADD COLUMN credential_expires_at timestamptz,
  ADD COLUMN credential_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN auth_checked_at timestamptz,
  ADD COLUMN reauth_required boolean NOT NULL DEFAULT false;
ALTER TABLE personal_drive_oauth ADD COLUMN renewal_drive uuid,
  ADD COLUMN renewal_revision integer,
  ADD COLUMN renewal_allow_legacy boolean NOT NULL DEFAULT false;
