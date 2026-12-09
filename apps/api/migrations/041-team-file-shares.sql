CREATE TABLE team_file_share (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  file_id uuid NOT NULL REFERENCES doc_artcl(artcl_idntfr) ON DELETE CASCADE,
  space_id integer NOT NULL REFERENCES doc_space,
  creator_id uuid NOT NULL REFERENCES user_acnt ON DELETE CASCADE,
  revision integer NOT NULL,
  allow_download boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX team_file_share_file ON team_file_share(file_id, created_at DESC);
CREATE INDEX team_file_share_creator ON team_file_share(creator_id, space_id) WHERE revoked_at IS NULL;

CREATE TABLE team_file_share_access (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  share_id uuid NOT NULL REFERENCES team_file_share ON DELETE CASCADE,
  accessed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  action text NOT NULL CHECK (action IN ('view','download')),
  allowed boolean NOT NULL
);
CREATE INDEX team_file_share_history ON team_file_share_access(share_id, id DESC);

-- Restoring a file or reinstating a membership must not reactivate old links.
CREATE FUNCTION revoke_file_shares() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE team_file_share SET revoked_at=now()
  WHERE file_id=OLD.artcl_idntfr AND revoked_at IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER revoke_file_shares AFTER UPDATE OF del_grp_idntfr,cn_ver_no,doc_space_idntfr ON doc_artcl
FOR EACH ROW WHEN (NEW.del_grp_idntfr IS NOT NULL OR NEW.cn_ver_no IS DISTINCT FROM OLD.cn_ver_no
  OR NEW.doc_space_idntfr IS DISTINCT FROM OLD.doc_space_idntfr)
EXECUTE FUNCTION revoke_file_shares();

CREATE FUNCTION revoke_member_shares() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR NEW.team_role_cd='viewer' OR NEW.doc_space_idntfr<>OLD.doc_space_idntfr THEN
    UPDATE team_file_share SET revoked_at=now()
    WHERE creator_id=OLD.acnt_idntfr AND space_id=OLD.doc_space_idntfr AND revoked_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER revoke_member_shares AFTER DELETE OR UPDATE ON doc_space_acs_authrt
FOR EACH ROW EXECUTE FUNCTION revoke_member_shares();

CREATE FUNCTION revoke_suspended_account_shares() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE team_file_share SET revoked_at=now()
  WHERE creator_id=OLD.acnt_idntfr AND revoked_at IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER revoke_suspended_account_shares AFTER UPDATE OF acnt_stts_cd ON user_acnt
FOR EACH ROW WHEN (OLD.acnt_stts_cd='active' AND NEW.acnt_stts_cd<>'active')
EXECUTE FUNCTION revoke_suspended_account_shares();
