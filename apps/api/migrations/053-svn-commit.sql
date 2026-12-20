CREATE TABLE svn_commit_review (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), folder_id uuid NOT NULL,
 space_id integer NOT NULL REFERENCES doc_space, actor uuid NOT NULL REFERENCES user_acnt,
 connection_id uuid NOT NULL, binding_id uuid NOT NULL, directory text NOT NULL,
 repository_uuid text NOT NULL, base_revision bigint NOT NULL, message text NOT NULL,
 changes jsonb NOT NULL, status text NOT NULL DEFAULT 'pending'
 CHECK(status IN ('pending','rejected','running','uncertain','done','cancelled')),
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes',
 approved_at timestamptz, revision bigint, completed_at timestamptz
);
CREATE UNIQUE INDEX svn_commit_one_running ON svn_commit_review(folder_id) WHERE status IN ('running','uncertain');
CREATE INDEX svn_commit_folder ON svn_commit_review(space_id,folder_id,created_at DESC);
ALTER TABLE svn_folder_policy ADD COLUMN repository_uuid text;
