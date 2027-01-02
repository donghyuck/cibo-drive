SELECT jsonb_build_object('id',doc_type_cd,'name',doc_type_nm,'description',doc_type_expln,'active',use_yn)
FROM doc_type_def ORDER BY (doc_type_cd='unclassified'),doc_type_nm,doc_type_cd
