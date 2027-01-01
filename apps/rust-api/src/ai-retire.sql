WITH RECURSIVE affected(id) AS (
        SELECT $1::uuid UNION ALL SELECT a.artcl_idntfr FROM affected p
        JOIN doc_artcl a ON a.up_artcl_idntfr=p.id WHERE a.doc_space_idntfr=$2
      ), uploads AS (
        DELETE FROM mcp_upld_req WHERE up_artcl_idntfr IN (SELECT id FROM affected)
      ), downloads AS (
        DELETE FROM mcp_download_request WHERE file_id IN (SELECT id FROM affected)
      ) DELETE FROM mcp_trash_cfm WHERE artcl_idntfr IN (SELECT id FROM affected)
          OR artcl_idntfr=ANY($3::uuid[])
