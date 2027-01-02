
      SELECT jsonb_build_object('id',d.id,'fileId',d.file_id,'fileName',f.artcl_nm,'path',f.path[1:cardinality(f.path)-1],
        'authorId',d.author_id,'author',u.user_eml_addr,'title',d.title,'body',d.body,'sourceUrl',d.source_url,
        'createdAt',to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt',to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'authorPicture',CASE WHEN u.prfl_img_url IS NOT NULL THEN '/api/notes/'||d.id||'/author-avatar' END)
      FROM tree f JOIN document_note d ON d.file_id=f.artcl_idntfr LEFT JOIN user_acnt u ON u.acnt_idntfr=d.author_id
      WHERE f.s3_objt_key IS NOT NULL AND ($4::uuid IS NULL OR d.file_id=$4) AND ($5::uuid IS NULL OR d.id=$5)
      ORDER BY d.updated_at DESC,d.id
