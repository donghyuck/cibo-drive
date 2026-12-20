CREATE TABLE ai_folder_policy (
  folder_id uuid PRIMARY KEY REFERENCES doc_artcl ON DELETE CASCADE,
  space_id integer NOT NULL REFERENCES doc_space,
  mode text NOT NULL CHECK (mode IN ('work','limit','blocked')),
  allow_create boolean NOT NULL,
  allow_update boolean NOT NULL,
  allow_delete boolean NOT NULL,
  manager_id uuid,
  delegated boolean NOT NULL DEFAULT false,
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  FOREIGN KEY (manager_id,space_id) REFERENCES doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr)
    ON DELETE SET NULL (manager_id),
  CHECK (mode='work' OR manager_id IS NULL),
  CHECK (mode<>'work' OR NOT delegated)
);
CREATE INDEX ai_folder_team ON ai_folder_policy(space_id,manager_id);
CREATE TABLE ai_policy_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  space_id integer NOT NULL,
  folder_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  before_policy jsonb,
  after_policy jsonb
);

-- Resolve the current ancestry, including the original parent of a trash batch.
CREATE FUNCTION ai_allowed(team integer, target uuid, operation text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH RECURSIVE path AS (
    SELECT artcl_idntfr,up_artcl_idntfr,storage_id FROM doc_artcl
    WHERE artcl_idntfr=target AND doc_space_idntfr=team
    UNION
    SELECT a.artcl_idntfr,a.up_artcl_idntfr,a.storage_id FROM doc_artcl a
    JOIN path p ON p.up_artcl_idntfr=a.artcl_idntfr WHERE a.doc_space_idntfr=team
  )
  SELECT coalesce(bool_or(up_artcl_idntfr IS NULL)
    AND bool_and(s.owner_space_idntfr IS NOT DISTINCT FROM team)
    AND bool_and(f.mode IS DISTINCT FROM 'blocked')
    AND (operation='read' OR (bool_or(f.mode='work') AND bool_and(
      CASE operation WHEN 'create' THEN f.allow_create WHEN 'update' THEN f.allow_update
        WHEN 'delete' THEN f.allow_delete ELSE false END))),false)
  FROM path LEFT JOIN ai_folder_policy f ON f.folder_id=path.artcl_idntfr AND f.space_id=team
  LEFT JOIN object_storage s USING(storage_id)
$$;
