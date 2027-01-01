SELECT to_jsonb(x) FROM (SELECT p.id AS "bindingId",p.connection_id AS "connectionId",p.project_id::text AS "projectId",p.project_path AS path,c.origin,p.space_id IS NULL AS personal,p.review_enabled AS "reviewEnabled",
    ARRAY(SELECT label FROM gitlab_project_label x WHERE x.project=p.id ORDER BY label) AS labels
    FROM gitlab_project p JOIN gitlab_connection c ON c.id=p.connection_id
    WHERE c.account_id=$1 AND (p.space_id=NULLIF($2,0) OR p.space_id IS NULL) AND (NOT $3 OR p.review_enabled)
    AND true ORDER BY p.project_path) x
