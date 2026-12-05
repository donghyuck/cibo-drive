ALTER TABLE object_storage ADD COLUMN team_managed boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN object_storage.team_managed IS '팀 관리자가 등록하고 관리하는 연결. 기존 연결은 서비스 운영자가 관리';
