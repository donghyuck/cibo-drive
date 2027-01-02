SELECT jsonb_build_object('id',id,'provider',provider,'rootName',root_name,'configured',root_id IS NOT NULL,
 'roots',CASE WHEN root_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('id',root_id,'name',root_name)) || additional_roots END,
 'auth',jsonb_build_object('expiresAt',to_char(credential_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'state',CASE WHEN reauth_required OR credential_expires_at<=now() THEN 'reauth_required'
 WHEN credential_expires_at<=now()+interval '7 days' THEN 'expiring' ELSE 'ok' END))
FROM personal_drive_connection WHERE account_id=$1 AND provider IN ('google','onedrive') ORDER BY created_at,id
