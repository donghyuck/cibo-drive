SELECT to_jsonb(x) FROM (
SELECT p.folder_id,c.address,c.account_id=$3 AS owned,
      EXISTS(SELECT FROM doc_space_acs_authrt m WHERE m.doc_space_idntfr=p.space_id AND m.acnt_idntfr=$3 AND m.team_role_cd='admin') AS admin,p.directory,p.push_create,p.push_update,p.push_delete,p.allow_create,p.allow_update,p.allow_delete
     FROM svn_folder_policy p JOIN personal_svn_connection c ON c.id=p.connection_id
     WHERE p.space_id=$1 AND p.folder_id=ANY($2::uuid[])
) x
