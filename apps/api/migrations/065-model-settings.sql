CREATE TABLE model_setting (
  kind text PRIMARY KEY CHECK(kind IN ('embedding','inference')),
  revision integer NOT NULL CHECK(revision>0),
  endpoint text NOT NULL,
  enabled boolean NOT NULL,
  model text NOT NULL,
  dimensions integer NOT NULL CHECK(dimensions BETWEEN 0 AND 8192),
  input_rate numeric,
  output_rate numeric,
  sealed_key text
);
