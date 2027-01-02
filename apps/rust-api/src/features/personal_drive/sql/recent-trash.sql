SELECT p.id,t.item_id,t.root_id,t.name,t.is_folder,
 to_char(t.trashed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      FROM personal_drive_connection p
      JOIN user_acnt a ON a.acnt_idntfr=p.account_id
      CROSS JOIN LATERAL jsonb_to_recordset(p.recent_trash)
        AS t(item_id text,root_id text,name text,is_folder boolean,trashed_at timestamptz)
      WHERE p.account_id=$1 AND p.provider='onedrive' AND a.acnt_stts_cd='active'
        AND (p.root_id=t.root_id OR p.additional_roots @> jsonb_build_array(jsonb_build_object('id',t.root_id)))
        AND t.trashed_at>now()-interval '30 days'
      ORDER BY t.trashed_at DESC,p.id,t.item_id LIMIT $2 OFFSET $3
