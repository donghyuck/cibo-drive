UPDATE personal_drive_connection AS p SET recent_trash=jsonb_build_array(jsonb_build_object(
          'item_id',$2::text,'root_id',$3::text,'name',$4::text,'is_folder',$5::boolean,'trashed_at',now()
        )) || COALESCE((
          SELECT jsonb_agg(t.record ORDER BY t.position)
          FROM jsonb_array_elements(p.recent_trash) WITH ORDINALITY AS t(record,position)
          WHERE t.record->>'item_id'<>$2 AND (t.record->>'trashed_at')::timestamptz>now()-interval '30 days'
        ), '[]'::jsonb)
        WHERE p.id=$1 AND p.account_id=$6 AND p.provider='onedrive'
