ALTER TABLE doc_space_acs_authrt ADD COLUMN root_acl_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE team_drive_permission (
  account_id uuid NOT NULL,
  space_id integer NOT NULL,
  storage_id integer NOT NULL REFERENCES object_storage(storage_id) ON DELETE CASCADE,
  can_read boolean NOT NULL DEFAULT false,
  can_create boolean NOT NULL DEFAULT false,
  can_update boolean NOT NULL DEFAULT false,
  can_delete boolean NOT NULL DEFAULT false,
  PRIMARY KEY(account_id,space_id,storage_id),
  FOREIGN KEY(account_id,space_id) REFERENCES doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr) ON DELETE CASCADE,
  CHECK(can_read OR NOT (can_create OR can_update OR can_delete))
);

CREATE FUNCTION drive_root_allowed(actor uuid, team integer, storage integer, operation text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM doc_space_acs_authrt m
    JOIN user_acnt a USING(acnt_idntfr)
    JOIN object_storage s ON s.owner_space_idntfr=m.doc_space_idntfr
    LEFT JOIN team_drive_permission p ON p.account_id=m.acnt_idntfr AND p.space_id=m.doc_space_idntfr AND p.storage_id=s.storage_id
    WHERE m.acnt_idntfr=actor AND m.doc_space_idntfr=team AND s.storage_id=storage AND a.acnt_stts_cd='active'
      AND (operation='read' OR (operation='purge' AND (m.team_role_cd='admin' OR m.trash_purge_yn)) OR (operation IN ('create','update','delete') AND m.team_role_cd IN ('admin','editor')))
      AND (NOT m.root_acl_enabled OR (p.can_read AND CASE operation
        WHEN 'read' THEN true WHEN 'create' THEN p.can_create WHEN 'update' THEN p.can_update
        WHEN 'delete' THEN p.can_delete WHEN 'purge' THEN p.can_delete ELSE false END))
  );
$$;

-- The role is used only inside authenticated requests with explicit drive grants.
-- Existing service jobs and legacy memberships keep the original database access.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cibo_drive_scoped') THEN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolcreaterole OR rolsuper)) THEN
      RAISE EXCEPTION 'DBA must provision cibo_drive_scoped and grant SET membership to the application role before migration';
    END IF;
    CREATE ROLE cibo_drive_scoped NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cibo_drive_scoped' AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN
    RAISE EXCEPTION 'Invalid scoped database role';
  END IF;
  IF NOT pg_has_role(current_user,'cibo_drive_scoped','SET') THEN
    EXECUTE format('GRANT cibo_drive_scoped TO %I WITH SET TRUE',current_user);
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO cibo_drive_scoped',current_schema());
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO cibo_drive_scoped',current_schema());
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO cibo_drive_scoped',current_schema());
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON %I.team_drive_permission FROM cibo_drive_scoped',current_schema());
END $$;

CREATE FUNCTION scoped_drive_allowed(team integer, storage integer, operation text)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN team = nullif(current_setting('cibo.drive_space', true),'')::integer
    AND drive_root_allowed(nullif(current_setting('cibo.drive_actor',true),'')::uuid,team,storage,operation);
END $$;

ALTER TABLE doc_artcl ENABLE ROW LEVEL SECURITY;
CREATE POLICY scoped_drive_fetch ON doc_artcl FOR SELECT TO cibo_drive_scoped
  USING (scoped_drive_allowed(doc_space_idntfr,storage_id,'read'));
CREATE POLICY scoped_drive_insert ON doc_artcl FOR INSERT TO cibo_drive_scoped
  WITH CHECK (scoped_drive_allowed(doc_space_idntfr,storage_id,'create'));
CREATE POLICY scoped_drive_update ON doc_artcl FOR UPDATE TO cibo_drive_scoped
  USING (scoped_drive_allowed(doc_space_idntfr,storage_id,'read'))
  WITH CHECK (scoped_drive_allowed(doc_space_idntfr,storage_id,'read'));
CREATE POLICY scoped_drive_delete ON doc_artcl FOR DELETE TO cibo_drive_scoped
  USING (scoped_drive_allowed(doc_space_idntfr,storage_id,'delete'));

CREATE FUNCTION guard_scoped_drive_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE operation text;
BEGIN
  IF current_user='cibo_drive_scoped' THEN
    IF NEW.storage_id<>OLD.storage_id OR NEW.doc_space_idntfr<>OLD.doc_space_idntfr THEN
      RAISE EXCEPTION 'Changing storage or team is forbidden' USING ERRCODE='42501';
    END IF;
    operation := CASE WHEN NEW.del_grp_idntfr IS NOT NULL AND OLD.del_grp_idntfr IS NULL
      THEN 'delete' ELSE 'update' END;
    IF NOT coalesce(scoped_drive_allowed(OLD.doc_space_idntfr,OLD.storage_id,operation),false) THEN
      RAISE EXCEPTION 'Drive permission denied' USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER scoped_drive_update_guard BEFORE UPDATE ON doc_artcl
FOR EACH ROW EXECUTE FUNCTION guard_scoped_drive_update();

-- Extra document-derived data shares the root visibility of its parent document.
DO $$
DECLARE relation text; column_name text;
BEGIN
  FOR relation,column_name IN SELECT * FROM (VALUES
    ('doc_artcl_ver','artcl_idntfr'),('doc_artcl_txt','artcl_idntfr'),
    ('doc_sctn_idx','artcl_idntfr'),('doc_sctn_prefix','artcl_idntfr'),
    ('doc_cmp_sctn','artcl_idntfr'),('document_note','file_id'),
    ('team_item_label','item_id'),('ai_folder_policy','folder_id'),
    ('ai_job_file','file_id'),('ai_event','file_id'),('ai_policy_history','folder_id'),
    ('svn_folder_policy','folder_id'),('svn_commit_review','folder_id'),
    ('team_file_share','file_id'),('mcp_download_request','file_id'),('mcp_trash_cfm','artcl_idntfr')
  ) AS t(relation,column_name)
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY scoped_document ON %I TO cibo_drive_scoped USING (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=%I.%I)) WITH CHECK (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=%I.%I))',
      relation,relation,column_name,relation,column_name);
  END LOOP;
END $$;

-- Notes, labels and sharing are changes to an existing file's metadata.
DO $$
DECLARE relation text; column_name text;
BEGIN
  FOR relation,column_name IN SELECT * FROM (VALUES
    ('document_note','file_id'),('team_item_label','item_id'),
    ('ai_folder_policy','folder_id')
  ) AS t(relation,column_name)
  LOOP
    EXECUTE format('DROP POLICY scoped_document ON %I',relation);
    EXECUTE format('CREATE POLICY scoped_metadata_read ON %I FOR SELECT TO cibo_drive_scoped USING (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=%I.%I))',
      relation,relation,column_name);
    EXECUTE format('CREATE POLICY scoped_metadata_insert ON %I FOR INSERT TO cibo_drive_scoped WITH CHECK (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=%I.%I AND scoped_drive_allowed(a.doc_space_idntfr,a.storage_id,''update'')))',
      relation,relation,column_name);
    EXECUTE format('CREATE POLICY scoped_metadata_update ON %I FOR UPDATE TO cibo_drive_scoped USING (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=%I.%I AND scoped_drive_allowed(a.doc_space_idntfr,a.storage_id,''update''))) WITH CHECK (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=%I.%I AND scoped_drive_allowed(a.doc_space_idntfr,a.storage_id,''update'')))',
      relation,relation,column_name,relation,column_name);
    EXECUTE format('CREATE POLICY scoped_metadata_delete ON %I FOR DELETE TO cibo_drive_scoped USING (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=%I.%I AND scoped_drive_allowed(a.doc_space_idntfr,a.storage_id,''update'')))',
      relation,relation,column_name);
  END LOOP;
END $$;

ALTER TABLE mcp_upld_req ENABLE ROW LEVEL SECURITY;
CREATE POLICY scoped_upload_ticket ON mcp_upld_req TO cibo_drive_scoped
  USING (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=mcp_upld_req.up_artcl_idntfr))
  WITH CHECK (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=mcp_upld_req.up_artcl_idntfr));

-- A retained version has its own storage identity; check both the parent file
-- and the original storage in case a later migration introduces cross-root moves.
DROP POLICY scoped_document ON doc_artcl_ver;
CREATE POLICY scoped_version ON doc_artcl_ver TO cibo_drive_scoped
  USING (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=doc_artcl_ver.artcl_idntfr
    AND scoped_drive_allowed(a.doc_space_idntfr,doc_artcl_ver.storage_id,'read')))
  WITH CHECK (EXISTS (SELECT 1 FROM doc_artcl a WHERE a.artcl_idntfr=doc_artcl_ver.artcl_idntfr
    AND scoped_drive_allowed(a.doc_space_idntfr,doc_artcl_ver.storage_id,'read')));
