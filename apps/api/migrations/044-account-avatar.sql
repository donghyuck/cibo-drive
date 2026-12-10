ALTER TABLE user_acnt ADD COLUMN prfl_img_url text;
COMMENT ON COLUMN user_acnt.prfl_img_url IS '최근 검증된 Google 로그인에서 받은 프로필 이미지 주소';

WITH latest_login AS (
  SELECT DISTINCT ON (acnt_idntfr) acnt_idntfr, prfl_img_url
  FROM lgn_ssn
  ORDER BY acnt_idntfr, expry_dt DESC, ssn_tkn_sha256
)
UPDATE user_acnt AS account
SET prfl_img_url = latest_login.prfl_img_url
FROM latest_login
WHERE account.acnt_idntfr = latest_login.acnt_idntfr;
