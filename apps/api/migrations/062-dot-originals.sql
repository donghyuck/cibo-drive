-- Separate from the OAuth grant for originals across an entire team.
ALTER TABLE ai_folder_policy ADD COLUMN chatgpt_reader uuid REFERENCES user_acnt(acnt_idntfr) ON DELETE SET NULL,
 ADD CONSTRAINT chatgpt_work_reader CHECK (chatgpt_reader IS NULL OR mode='work');
