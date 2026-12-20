ALTER TABLE mcp_acs_tkn ADD COLUMN original_read_yn boolean NOT NULL DEFAULT false;

CREATE TABLE mcp_download_request (
  ticket_hash text PRIMARY KEY,
  token_id uuid NOT NULL REFERENCES mcp_acs_tkn ON DELETE CASCADE,
  file_id uuid NOT NULL REFERENCES doc_artcl ON DELETE CASCADE,
  revision integer NOT NULL,
  storage_id integer NOT NULL,
  object_key text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '2 minutes'
);
CREATE INDEX mcp_download_expiry ON mcp_download_request(expires_at);
CREATE INDEX mcp_download_token ON mcp_download_request(token_id);
CREATE INDEX mcp_download_file ON mcp_download_request(file_id);
