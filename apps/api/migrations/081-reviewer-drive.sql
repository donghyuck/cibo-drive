CREATE TABLE IF NOT EXISTS reviewer_drive (
 id uuid PRIMARY KEY,
 storage_id integer NOT NULL REFERENCES object_storage(storage_id),
 prefix text NOT NULL CHECK(prefix='reviewer/atlas/'),
 principal text NOT NULL UNIQUE CHECK(principal='atlas-review'),
 display_name text NOT NULL,
 UNIQUE(storage_id,prefix)
);
