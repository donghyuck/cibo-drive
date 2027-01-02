SELECT to_jsonb(x) FROM (SELECT a.acnt_idntfr AS id,user_eml_addr AS email,acnt_stts_cd AS status,role_cd AS role,
        m.doc_space_idntfr AS space_id,m.team_role_cd AS "teamRole",m.trash_purge_yn AS purge,oidc_subject=$1 AS master,to_char(a.withdraw_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "withdrawUntil",
        coalesce(m.root_acl_enabled,false) AS "rootAclEnabled",
        coalesce((SELECT jsonb_agg(jsonb_build_object('storageId',s.storage_id,'name',s.display_name,'provider',s.provider,
          'read',CASE WHEN m.root_acl_enabled THEN coalesce(p.can_read,false) ELSE m.acnt_idntfr IS NOT NULL END,
          'create',CASE WHEN m.root_acl_enabled THEN coalesce(p.can_create,false) ELSE coalesce(m.team_role_cd IN ('admin','editor'),false) END,
          'update',CASE WHEN m.root_acl_enabled THEN coalesce(p.can_update,false) ELSE coalesce(m.team_role_cd IN ('admin','editor'),false) END,
          'delete',CASE WHEN m.root_acl_enabled THEN coalesce(p.can_delete,false) ELSE coalesce(m.team_role_cd IN ('admin','editor'),false) END
        ) ORDER BY s.storage_id) FROM object_storage s JOIN doc_artcl root ON root.storage_id=s.storage_id
          AND root.doc_space_idntfr=s.owner_space_idntfr AND root.up_artcl_idntfr IS NULL AND root.del_grp_idntfr IS NULL
          LEFT JOIN team_drive_permission p ON p.account_id=a.acnt_idntfr AND p.space_id=s.owner_space_idntfr AND p.storage_id=s.storage_id
          WHERE s.owner_space_idntfr=coalesce(m.doc_space_idntfr,1)), '[]'::jsonb) AS "drivePermissions",
        coalesce((SELECT jsonb_agg(jsonb_build_object(
          'spaceId',sp.doc_space_idntfr,'name',sp.doc_space_nm,'access',other.acnt_idntfr IS NOT NULL,
          'role',coalesce(other.team_role_cd,'viewer'),'purge',coalesce(other.trash_purge_yn,false),
          'rootAclEnabled',coalesce(other.root_acl_enabled,false),'drives',
          coalesce((SELECT jsonb_agg(jsonb_build_object('storageId',s.storage_id,'name',s.display_name,'provider',s.provider,
            'read',CASE WHEN other.root_acl_enabled THEN coalesce(p.can_read,false) ELSE other.acnt_idntfr IS NOT NULL END,
            'create',CASE WHEN other.root_acl_enabled THEN coalesce(p.can_create,false) ELSE coalesce(other.team_role_cd IN ('admin','editor'),false) END,
            'update',CASE WHEN other.root_acl_enabled THEN coalesce(p.can_update,false) ELSE coalesce(other.team_role_cd IN ('admin','editor'),false) END,
            'delete',CASE WHEN other.root_acl_enabled THEN coalesce(p.can_delete,false) ELSE coalesce(other.team_role_cd IN ('admin','editor'),false) END
          ) ORDER BY s.storage_id) FROM object_storage s JOIN doc_artcl root ON root.storage_id=s.storage_id
            AND root.doc_space_idntfr=s.owner_space_idntfr AND root.up_artcl_idntfr IS NULL AND root.del_grp_idntfr IS NULL
            LEFT JOIN team_drive_permission p ON p.account_id=a.acnt_idntfr AND p.space_id=sp.doc_space_idntfr AND p.storage_id=s.storage_id
            WHERE s.owner_space_idntfr=sp.doc_space_idntfr),'[]'::jsonb)
        ) ORDER BY sp.doc_space_idntfr) FROM doc_space sp
          LEFT JOIN doc_space_acs_authrt other ON other.doc_space_idntfr=sp.doc_space_idntfr AND other.acnt_idntfr=a.acnt_idntfr
          WHERE sp.doc_space_idntfr<>coalesce(m.doc_space_idntfr,1)),'[]'::jsonb) AS "otherSpaces"
        FROM user_acnt a LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND m.default_yn WHERE a.oidc_issuer<>'urn:cibo:closed' ORDER BY user_eml_addr) x
