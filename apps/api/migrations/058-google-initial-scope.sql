-- Consent intent belongs to the one-time OAuth state, not to a callback parameter.
ALTER TABLE personal_drive_oauth ADD COLUMN request_write boolean NOT NULL DEFAULT false;
