CREATE TABLE member_auto_approval (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 0,
  spaces jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(spaces)='array')
);
INSERT INTO member_auto_approval(singleton) VALUES(true);
