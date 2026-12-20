-- Existing pull grants are independent. Commit grants must be set explicitly.
ALTER TABLE svn_folder_policy
  ADD COLUMN push_create boolean NOT NULL DEFAULT false,
  ADD COLUMN push_update boolean NOT NULL DEFAULT false,
  ADD COLUMN push_delete boolean NOT NULL DEFAULT false;
