SELECT to_jsonb(x) FROM (
SELECT s.id,s.allow_download,to_char(s.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') expires_at,a.artcl_nm AS name,a.storage_id,a.s3_objt_key AS object_key,
          s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND a.cn_ver_no=s.revision
            AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NOT NULL AND o.owner_space_idntfr=s.space_id
            AND u.acnt_stts_cd='active' AND m.team_role_cd IN ('admin','editor')
            AND drive_root_allowed(s.creator_id,s.space_id,a.storage_id,'read') AS valid,
          CASE WHEN NOT $2 AND t.prcs_stts_cd='ready' THEN
            ARRAY(SELECT CASE WHEN lower(a.artcl_nm) LIKE '%.pptx'
              THEN '슬라이드 ' || (t.src_sctn_list->i->>'start') || chr(10) ELSE '' END ||
              (t.src_sctn_list->i->>'text') FROM generate_series($3::int,
              least($3::int+19,jsonb_array_length(t.src_sctn_list)-1)) i ORDER BY i) END AS parts,
          jsonb_array_length(t.src_sctn_list) AS total, t.prcs_stts_cd AS extraction
        FROM team_file_share s JOIN doc_artcl a ON a.artcl_idntfr=s.file_id AND a.doc_space_idntfr=s.space_id
        JOIN object_storage o ON o.storage_id=a.storage_id JOIN user_acnt u ON u.acnt_idntfr=s.creator_id
        LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=s.creator_id AND m.doc_space_idntfr=s.space_id
        LEFT JOIN doc_artcl_txt t ON t.artcl_idntfr=s.file_id AND NOT $2
        WHERE s.token_hash=$1 FOR SHARE OF s
) x
