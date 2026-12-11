CREATE TABLE svn_access_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  allowed_paths text[] NOT NULL CHECK (cardinality(allowed_paths) <= 8),
  revision integer NOT NULL CHECK (revision > 0)
);
