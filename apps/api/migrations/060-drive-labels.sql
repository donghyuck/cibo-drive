-- Definitions belong to one team. Personal references never enter team exports.
CREATE TABLE drive_label (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 space_id integer NOT NULL REFERENCES doc_space ON DELETE CASCADE,
 name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 48),
 color text NOT NULL CHECK (color IN ('teal','blue','violet','amber','rose','green')),
 aliases text[] NOT NULL DEFAULT '{}',
 description text NOT NULL DEFAULT '',
 inherit boolean NOT NULL DEFAULT true,
 creator uuid REFERENCES user_acnt ON DELETE SET NULL,
 revision integer NOT NULL DEFAULT 1,
 UNIQUE(space_id,id)
);
CREATE UNIQUE INDEX drive_label_name ON drive_label(space_id,lower(name));
CREATE TABLE team_item_label (
 item_id uuid NOT NULL REFERENCES doc_artcl ON DELETE CASCADE,
 label_id uuid NOT NULL,
 space_id integer NOT NULL,
 FOREIGN KEY(space_id,label_id) REFERENCES drive_label(space_id,id) ON DELETE CASCADE,
 PRIMARY KEY(item_id,label_id)
);
CREATE INDEX team_item_label_lookup ON team_item_label(space_id,label_id);
CREATE TABLE personal_item_label (
 drive_id uuid NOT NULL REFERENCES personal_drive_connection ON DELETE CASCADE,
 item_id text NOT NULL,
 label_id uuid NOT NULL REFERENCES drive_label ON DELETE CASCADE,
 PRIMARY KEY(drive_id,item_id,label_id)
);
CREATE INDEX personal_item_label_lookup ON personal_item_label(label_id);
