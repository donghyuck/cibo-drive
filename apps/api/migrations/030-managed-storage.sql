ALTER TABLE object_storage
  ADD COLUMN provider text CHECK (provider IN ('oci','naver')),
  ADD COLUMN region text,
  ADD COLUMN endpoint text,
  ADD COLUMN bucket text,
  ADD COLUMN sealed_credentials text,
  ADD COLUMN tested_at timestamptz,
  ADD COLUMN connection_state text NOT NULL DEFAULT 'environment'
    CHECK (connection_state IN ('environment','registered','verified','active')),
  ADD UNIQUE(endpoint,bucket);
-- Keep the original OCI root and allow one top-level folder per storage in each space.
DROP INDEX single_root;
CREATE UNIQUE INDEX single_storage_root ON doc_artcl(doc_space_idntfr,storage_id)
  WHERE up_artcl_idntfr IS NULL;
CREATE TABLE embedding_secret (
  singleton boolean PRIMARY KEY CHECK (singleton),
  model text NOT NULL,
  sealed_key text NOT NULL
);
