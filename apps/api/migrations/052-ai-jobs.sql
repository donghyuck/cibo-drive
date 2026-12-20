ALTER TABLE doc_space ADD COLUMN history_count integer NOT NULL DEFAULT 3 CHECK (history_count BETWEEN 1 AND 50);
CREATE TABLE ai_job (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), space_id integer NOT NULL REFERENCES doc_space,
 actor uuid NOT NULL REFERENCES user_acnt, client_name text NOT NULL, title text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), active_until timestamptz NOT NULL,
 explicit_job boolean NOT NULL, closed_at timestamptz
);
CREATE INDEX ai_job_team ON ai_job(space_id,created_at DESC);
CREATE TABLE ai_event (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid NOT NULL REFERENCES ai_job,
 file_id uuid NOT NULL, action text NOT NULL, before_state jsonb, after_state jsonb,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), restored_at timestamptz, restored_by uuid,
 svn_revision bigint
);
CREATE INDEX ai_event_file ON ai_event(file_id,created_at DESC);
CREATE INDEX ai_event_job ON ai_event(job_id);
CREATE TABLE ai_job_file (
 job_id uuid NOT NULL REFERENCES ai_job, file_id uuid NOT NULL, base_version integer NOT NULL,
 attempts integer NOT NULL DEFAULT 0, PRIMARY KEY(job_id,file_id)
);
ALTER TABLE mcp_upld_req ADD COLUMN job_id uuid REFERENCES ai_job,
 ADD COLUMN conflict jsonb, ADD COLUMN conflict_bytes bytea, ADD COLUMN conflict_id uuid UNIQUE;
ALTER TABLE mcp_trash_cfm ADD COLUMN job_id uuid REFERENCES ai_job;
CREATE FUNCTION ai_capture_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE job uuid := nullif(current_setting('cibo.ai_job',true),'')::uuid;
        kind text;
        before_value jsonb;
BEGIN
 IF job IS NULL THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN kind:='create';
 ELSE
   IF NEW.cn_ver_no<>OLD.cn_ver_no THEN kind:='update';
   ELSIF NEW.del_grp_idntfr IS DISTINCT FROM OLD.del_grp_idntfr THEN
     IF coalesce(NEW.del_grp_idntfr,OLD.del_grp_idntfr)<>NEW.artcl_idntfr THEN RETURN NEW; END IF;
     kind:=CASE WHEN NEW.del_grp_idntfr IS NULL THEN 'restore' ELSE 'trash' END;
   ELSIF NEW.up_artcl_idntfr IS DISTINCT FROM OLD.up_artcl_idntfr THEN kind:='move';
   ELSIF NEW.artcl_nm<>OLD.artcl_nm THEN kind:='rename';
   ELSE RETURN NEW; END IF;
   before_value:=jsonb_build_object('name',OLD.artcl_nm,'parent',OLD.up_artcl_idntfr,'revision',OLD.cn_ver_no,'sha256',OLD.file_sha256,'trash',OLD.del_grp_idntfr);
 END IF;
 INSERT INTO ai_event(job_id,file_id,action,before_state,after_state)
 VALUES(job,NEW.artcl_idntfr,kind,before_value,jsonb_build_object('name',NEW.artcl_nm,'parent',NEW.up_artcl_idntfr,'revision',NEW.cn_ver_no,'sha256',NEW.file_sha256,'trash',NEW.del_grp_idntfr,'folder',NEW.s3_objt_key IS NULL));
 RETURN NEW;
END $$;
CREATE TRIGGER ai_file_change AFTER INSERT OR UPDATE ON doc_artcl FOR EACH ROW
 WHEN (nullif(current_setting('cibo.ai_job',true),'') IS NOT NULL) EXECUTE FUNCTION ai_capture_change();
