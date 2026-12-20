-- Private credentials and linked project metadata are excluded from team archives.
CREATE TABLE gitlab_connection (
 id uuid PRIMARY KEY,
 account_id uuid NOT NULL REFERENCES user_acnt ON DELETE CASCADE,
 origin text NOT NULL,
 user_id bigint NOT NULL CHECK(user_id>0),
 username text NOT NULL,
 sealed_token text NOT NULL,
 UNIQUE(account_id,origin,user_id)
);
CREATE TABLE gitlab_project (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 connection_id uuid NOT NULL REFERENCES gitlab_connection ON DELETE CASCADE,
 space_id integer NOT NULL REFERENCES doc_space ON DELETE CASCADE,
 project_id bigint NOT NULL CHECK(project_id>0),
 project_path text NOT NULL,
 review_enabled boolean NOT NULL DEFAULT false,
 UNIQUE(connection_id,space_id,project_id),
 UNIQUE(space_id,id)
);
CREATE TABLE gitlab_project_label (
 space_id integer NOT NULL,
 project uuid NOT NULL,
 label uuid NOT NULL,
 PRIMARY KEY(project,label),
 FOREIGN KEY(space_id,project) REFERENCES gitlab_project(space_id,id) ON DELETE CASCADE,
 FOREIGN KEY(space_id,label) REFERENCES drive_label(space_id,id) ON DELETE CASCADE
);
CREATE INDEX gitlab_label_lookup ON gitlab_project_label(space_id,label);
