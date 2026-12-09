CREATE TABLE document_note (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id uuid NOT NULL REFERENCES doc_artcl(artcl_idntfr) ON DELETE CASCADE,
  author_id uuid REFERENCES user_acnt(acnt_idntfr) ON DELETE SET NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 12000),
  source_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX document_note_file ON document_note(file_id,updated_at DESC);
