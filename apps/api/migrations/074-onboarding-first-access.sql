ALTER TABLE user_acnt ADD COLUMN onboarding_seen_at timestamptz;
-- Existing active and suspended members already know the workspace.
UPDATE user_acnt SET onboarding_seen_at=now() WHERE acnt_stts_cd<>'pending';
