SELECT jsonb_build_object('id',id,'provider',provider,'address',address,'mcpEnabled',mcp_enabled,
 'attachmentEnabled',attachment_enabled,'sendEnabled',send_enabled AND (NOT $2 OR $4),
 'driveAttachmentEnabled',drive_attachment_enabled AND (NOT $2 OR $4),
 'chatSendEnabled',CASE WHEN $2 THEN $5 AND EXISTS(
   SELECT FROM mcp_acs_tkn t WHERE t.tkn_idntfr=chat_send_token_id AND t.tkn_sha256=$3
   AND t.acnt_idntfr=$1 AND t.expry_dt>now()) ELSE chat_send_token_id IS NOT NULL END)
 || CASE WHEN $2 THEN jsonb_build_object('displayName',
   (CASE WHEN provider='bizbee' THEN '비즈비 메일' ELSE '네이버 메일' END)||' · '||address,
   'requiresSenderAddress',count(*) OVER (PARTITION BY provider)>1)
 ELSE jsonb_build_object('chatSendTokenId',chat_send_token_id) END
 FROM personal_mail_connection WHERE account_id=$1 AND (NOT $2 OR mcp_enabled) ORDER BY provider,address
