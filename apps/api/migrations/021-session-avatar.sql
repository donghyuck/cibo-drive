ALTER TABLE lgn_ssn ADD COLUMN prfl_img_url text;
COMMENT ON COLUMN lgn_ssn.prfl_img_url IS '검증된 Google 로그인에서 받은 본인 프로필 이미지 주소';
