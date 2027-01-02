SELECT to_jsonb(x) FROM (
SELECT s.id,to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",to_char(s.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt",s.allow_download AS "allowDownload",
        u.user_eml_addr AS creator,
        CASE WHEN s.revoked_at IS NOT NULL THEN 'revoked' WHEN s.expires_at<=now() THEN 'expired' ELSE 'active' END AS status,
        ARRAY(SELECT json_build_object('at',h.accessed_at,'action',h.action,'allowed',h.allowed)
          FROM team_file_share_access h WHERE h.share_id=s.id ORDER BY h.id DESC LIMIT 50) AS history
      FROM team_file_share s JOIN user_acnt u ON u.acnt_idntfr=s.creator_id
      WHERE s.file_id=$1 AND s.space_id=$2 AND (s.creator_id=$3 OR $4)
      ORDER BY s.created_at DESC
) x
