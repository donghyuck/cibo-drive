CREATE TABLE svn_folder_policy (
  folder_id uuid PRIMARY KEY REFERENCES doc_artcl(artcl_idntfr) ON DELETE CASCADE,
  space_id integer NOT NULL REFERENCES doc_space(doc_space_idntfr) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES personal_svn_connection(id) ON DELETE CASCADE,
  directory text NOT NULL,
  allow_create boolean NOT NULL DEFAULT false,
  allow_update boolean NOT NULL DEFAULT false,
  allow_delete boolean NOT NULL DEFAULT false
);
