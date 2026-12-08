CREATE TABLE catalog_isbn_setting (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true
);
INSERT INTO catalog_isbn_setting DEFAULT VALUES;

CREATE TABLE catalog_isbn_lookup (
  provider text NOT NULL,
  isbn text NOT NULL,
  record jsonb,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(provider,isbn)
);
