import { readFile } from 'node:fs/promises';
import pg from 'pg';

export async function migrate(db: pg.Pool) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(383201)');
    const needsStorageId = !(await client.query(
      "SELECT to_regclass(current_schema() || '.object_storage') AS id",
    )).rows[0].id;
    const needsTeamMembership = !(await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.doc_space_acs_authrt') AND attname='default_yn' AND NOT attisdropped",
    )).rowCount;
    const needsWebTeamScope = !(await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.lgn_ssn') AND attname='active_space_idntfr' AND NOT attisdropped",
    )).rowCount;
    const needsTeamStorageManagement = !(await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.object_storage') AND attname='team_managed' AND NOT attisdropped",
    )).rowCount;
    const needsPersonalDrives = !(await client.query(
      "SELECT to_regclass(current_schema() || '.personal_drive_connection') AS id",
    )).rows[0].id;
    const needsPersonalDriveFolders = !(await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.personal_drive_connection') AND attname='additional_roots' AND NOT attisdropped",
    )).rowCount;
    const needsPersonalUploadSearch = !(await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.personal_drive_connection') AND attname='recent_uploads' AND NOT attisdropped",
    )).rowCount;
    const needsPersonalDriveTrash = !(await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.personal_drive_connection') AND attname='recent_trash' AND NOT attisdropped",
    )).rowCount;
    const needsAccountAvatar = !(await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.user_acnt') AND attname='prfl_img_url' AND NOT attisdropped",
    )).rowCount;
    const needsPersonalSvn = !(await client.query("SELECT to_regclass(current_schema() || '.personal_svn_connection') AS tab")).rows[0].tab;
    const needsSvnPolicy = !(await client.query("SELECT to_regclass(current_schema() || '.svn_access_policy') AS tab")).rows[0].tab;
    const needsPersonalGitlab = !(await client.query("SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass(current_schema() || '.mcp_acs_tkn') AND conname='personal_mcp_read_only'")).rowCount;
    const needsServices = !(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.mcp_acs_tkn') AND attname='service_scopes' AND NOT attisdropped")).rowCount;
    const needsCompanyMail = !(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.mcp_acs_tkn') AND attname='personal_mail_yn' AND NOT attisdropped")).rowCount;
    const needsHistory = !(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.google_svn_binding') AND attname='mcp_history' AND NOT attisdropped")).rowCount;
    const needsWbs = !(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass(current_schema() || '.google_svn_binding') AND attname='mcp_wbs_file' AND NOT attisdropped")).rowCount;
    const needsDailyUsage = !(await client.query("SELECT to_regclass(current_schema() || '.embed_daily_usage') AS id")).rows[0].id;
    // Acquire before DDL: an older backup may still be copying its snapshot.
    if (needsServices || needsCompanyMail || needsHistory || needsWbs || needsDailyUsage || needsStorageId || needsTeamMembership || needsWebTeamScope || needsTeamStorageManagement ||
        needsPersonalDrives || needsPersonalDriveFolders || needsPersonalUploadSearch || needsPersonalDriveTrash || needsAccountAvatar || needsPersonalSvn || needsSvnPolicy || needsPersonalGitlab)
      await client.query('SELECT pg_advisory_xact_lock(73041, 16)');
    const catalog = await client.query(`
      SELECT relname FROM pg_class
      WHERE relnamespace = current_schema()::regnamespace
        AND relname IN ('accounts', 'user_acnt')
    `);
    const names = new Set(catalog.rows.map((row) => row.relname));
    if (names.has('accounts') && names.has('user_acnt'))
      throw new Error('Conflicting Cibo Drive schemas');
    if (!names.has('user_acnt')) {
      // Existing M1 databases already have the initial schema and seed data.
      const files = names.has('accounts')
        ? ['002-standard-names.sql']
        : ['001-initial.sql', '002-standard-names.sql'];
      for (const file of files) {
        const sql = await readFile(
          new URL('../migrations/' + file, import.meta.url),
          'utf8',
        );
        await client.query(sql);
      }
    }
    // The column and indexes are committed together. Avoid taking an
    // exclusive table lock on every subsequent application startup.
    const trashColumn = await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid='doc_artcl'::regclass AND attname='del_grp_idntfr' AND NOT attisdropped",
    );
    if (!trashColumn.rowCount) {
      await client.query(
        await readFile(
          new URL('../migrations/003-trash.sql', import.meta.url),
          'utf8',
        ),
      );
    }
    if (
      !(
        await client.query(
          "SELECT to_regclass(current_schema() || '.doc_artcl_txt') AS table_name",
        )
      ).rows[0].table_name
    ) {
      await client.query(
        await readFile(
          new URL('../migrations/004-document-text.sql', import.meta.url),
          'utf8',
        ),
      );
    }
    if (
      !(
        await client.query(
          "SELECT to_regclass(current_schema() || '.mcp_acs_tkn') AS table_name",
        )
      ).rows[0].table_name
    ) {
      await client.query(
        await readFile(
          new URL('../migrations/005-mcp-token.sql', import.meta.url),
          'utf8',
        ),
      );
    }
    const details = await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid='doc_artcl'::regclass AND attname='file_sz' AND NOT attisdropped",
    );
    if (!details.rowCount)
      await client.query(
        await readFile(
          new URL('../migrations/006-file-details.sql', import.meta.url),
          'utf8',
        ),
      );
    if (
      !(
        await client.query(
          "SELECT 1 FROM pg_attribute WHERE attrelid='doc_artcl_txt'::regclass AND attname='thmb_img' AND NOT attisdropped",
        )
      ).rowCount
    ) {
      await client.query(
        await readFile(
          new URL('../migrations/007-book-thumbnails.sql', import.meta.url),
          'utf8',
        ),
      );
    }
    if (
      !(
        await client.query(
          "SELECT 1 FROM pg_attribute WHERE attrelid='doc_artcl_txt'::regclass AND attname='srch_sctn_list' AND NOT attisdropped",
        )
      ).rowCount
    ) {
      await client.query(
        await readFile(
          new URL('../migrations/008-search-passages.sql', import.meta.url),
          'utf8',
        ),
      );
    }
    if (
      !(
        await client.query(
          "SELECT to_regclass(current_schema() || '.doc_sctn_idx') AS name",
        )
      ).rows[0].name
    ) {
      await client.query(
        await readFile(
          new URL('../migrations/009-passage-embeddings.sql', import.meta.url),
          'utf8',
        ),
      );
    }
    const oauth = await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid='mcp_acs_tkn'::regclass AND attname='oauth_rsrc_url' AND NOT attisdropped",
    );
    if (!oauth.rowCount)
      await client.query(
        await readFile(
          new URL('../migrations/010-mcp-oauth.sql', import.meta.url),
          'utf8',
        ),
      );
    if (
      !(
        await client.query(
          "SELECT to_regclass(current_schema() || '.mcp_rfrsh_tkn_hstry') AS name",
        )
      ).rows[0].name
    )
      await client.query(
        await readFile(
          new URL(
            '../migrations/011-mcp-oauth-refresh-history.sql',
            import.meta.url,
          ),
          'utf8',
        ),
      );
    const oauthClient = await client.query(
      "SELECT 1 FROM pg_attribute WHERE attrelid='mcp_acs_tkn'::regclass AND attname='oauth_clnt_id' AND NOT attisdropped",
    );
    if (!oauthClient.rowCount)
      await client.query(
        await readFile(new URL('../migrations/012-oauth-client.sql', import.meta.url), 'utf8'),
      );
    if (!(await client.query("SELECT to_regclass(current_schema() || '.mcp_upld_req') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/013-mcp-write.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.objt_del_wait') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/014-mcp-edit.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.mcp_trash_cfm') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/015-mcp-trash.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.doc_artcl_ver') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/016-file-versions.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='doc_artcl'::regclass AND attname='rstr_src_ver_no' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/017-file-version-restore.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='doc_space_acs_authrt'::regclass AND attname='trash_purge_yn' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/018-trash-purge.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.embed_use_stats') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/019-embedding-usage.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='doc_space'::regclass AND attname='file_upld_lmt_mib' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/020-upload-limit.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='lgn_ssn'::regclass AND attname='prfl_img_url' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/021-session-avatar.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='mcp_acs_tkn'::regclass AND attname='frst_inq_dt' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/022-chatgpt-first-read.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='doc_artcl_txt'::regclass AND attname='catalog_json' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/023-document-catalog.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.doc_cmp_sctn') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/024-comparison-passages.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='doc_cmp_sctn'::regclass AND attname='search_body' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/025-passage-search-body.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.doc_sctn_prefix') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/026-space-candidates.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='doc_artcl_txt'::regclass AND attname='cmp_src_meta' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/027-comparison-metadata.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.doc_type_def') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/028-document-types-and-keywords.sql', import.meta.url), 'utf8'));
    if (needsStorageId) {
      await client.query(await readFile(new URL('../migrations/029-storage-identity.sql', import.meta.url), 'utf8'));
    }
    if (!(await client.query("SELECT to_regclass(current_schema() || '.embedding_secret') AS id")).rows[0].id)
      await client.query(await readFile(new URL('../migrations/030-managed-storage.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='object_storage'::regclass AND attname='writes_paused' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/031-storage-writes.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT atthasdef FROM pg_attribute WHERE attrelid='mcp_upld_req'::regclass AND attname='storage_id' AND NOT attisdropped")).rows[0].atthasdef)
      await client.query(await readFile(new URL('../migrations/032-legacy-oci-upload-default.sql', import.meta.url), 'utf8'));
    if (needsTeamMembership)
      await client.query(await readFile(new URL('../migrations/033-team-membership-and-storage-ownership.sql', import.meta.url), 'utf8'));
    if (needsWebTeamScope)
      await client.query(await readFile(new URL('../migrations/034-web-session-team-scope.sql', import.meta.url), 'utf8'));
    if (needsTeamStorageManagement)
      await client.query(await readFile(new URL('../migrations/035-team-managed-storage.sql', import.meta.url), 'utf8'));
    if (needsPersonalDrives)
      await client.query(await readFile(new URL('../migrations/036-personal-drives.sql', import.meta.url), 'utf8'));
    if (needsPersonalDriveFolders)
      await client.query(await readFile(new URL('../migrations/037-personal-drive-folders.sql', import.meta.url), 'utf8'));
    if (needsPersonalUploadSearch)
      await client.query(await readFile(new URL('../migrations/038-personal-drive-recent-uploads.sql', import.meta.url), 'utf8'));
    if (needsPersonalDriveTrash)
      await client.query(await readFile(new URL('../migrations/039-personal-drive-trash.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.catalog_isbn_setting') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/040-isbn-enrichment.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.team_file_share') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/041-team-file-shares.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.personal_mail_connection') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/042-personal-mail.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.document_note') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/043-document-notes.sql', import.meta.url), 'utf8'));
    if (needsAccountAvatar)
      await client.query(await readFile(new URL('../migrations/044-account-avatar.sql', import.meta.url), 'utf8'));
    if (needsPersonalSvn)
      await client.query(await readFile(new URL('../migrations/045-personal-svn.sql', import.meta.url), 'utf8'));
    if (needsSvnPolicy)
      await client.query(await readFile(new URL('../migrations/046-svn-access-policy.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.svn_folder_policy') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/047-svn-folder-policy.sql', import.meta.url), 'utf8'));
    if (!(await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='svn_folder_policy' AND column_name='sync_baseline'")).rowCount)
      await client.query(await readFile(new URL('../migrations/048-svn-pull-baseline.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.mcp_download_request') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/049-mcp-originals.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.ai_folder_policy') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/050-ai-folder-policy.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='mcp_upld_req'::regclass AND attname='base_sha256' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/051-mcp-rework.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.ai_job') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/052-ai-jobs.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.svn_commit_review') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/053-svn-commit.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='personal_drive_oauth'::regclass AND attname='provider' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/054-google-drive.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.google_svn_binding') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/055-google-svn.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='google_svn_binding'::regclass AND attname='mcp_review_label' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/056-google-svn-review.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='google_svn_binding'::regclass AND attname='sync_state' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/057-google-selection.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='personal_drive_oauth'::regclass AND attname='request_write' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/058-google-initial-scope.sql', import.meta.url),'utf8'));
    // Preserve account IDs, memberships and history from earlier M1 builds.
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='google_svn_binding'::regclass AND attname='commit_log' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/059-google-commit.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.drive_label') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/060-drive-labels.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='svn_folder_policy'::regclass AND attname='push_create' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/061-team-svn-push.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='ai_folder_policy'::regclass AND attname='chatgpt_reader' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/062-dot-originals.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.gitlab_connection') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/063-gitlab.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='personal_mail_connection'::regclass AND attname='attachment_enabled' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/064-mail-attachments.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.model_setting') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/065-model-settings.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='personal_mail_connection'::regclass AND attname='send_enabled' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/066-mail-send.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='personal_mail_connection'::regclass AND attname='drive_attachment_enabled' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/067-mail-drive-attachments.sql', import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='personal_drive_connection'::regclass AND attname='mybox_revision' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/068-mybox.sql',import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.team_drive_permission') AS tab")).rows[0].tab) {
      await client.query('SELECT pg_advisory_xact_lock(73041, 16)');
      await client.query(await readFile(new URL('../migrations/069-team-drive-permissions.sql',import.meta.url),'utf8'));
    }
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='personal_mail_connection'::regclass AND attname='chat_send_token_id' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/070-mail-chat-approval.sql',import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.member_auto_approval') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/071-member-auto-approval.sql',import.meta.url),'utf8'));
    if (!(await client.query(
      "SELECT 1 FROM pg_policy WHERE polrelid='doc_sctn_idx'::regclass AND polname='scoped_document' AND obj_description(oid,'pg_policy')='072: uncorrelated visible parent document set'"
    )).rowCount)
      await client.query(await readFile(new URL('../migrations/072-scoped-index-visibility.sql',import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='personal_drive_connection'::regclass AND attname='credential_revision' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/073-personal-drive-renewal.sql',import.meta.url),'utf8'));
    if (!(await client.query("SELECT 1 FROM pg_attribute WHERE attrelid='user_acnt'::regclass AND attname='onboarding_seen_at' AND NOT attisdropped")).rowCount)
      await client.query(await readFile(new URL('../migrations/074-onboarding-first-access.sql',import.meta.url),'utf8'));
    if (needsPersonalGitlab)
      await client.query(await readFile(new URL('../migrations/075-personal-gitlab.sql',import.meta.url),'utf8'));
    if (needsDailyUsage)
      await client.query(await readFile(new URL('../migrations/076-daily-usage.sql',import.meta.url),'utf8'));
    if (needsWbs)
      await client.query(await readFile(new URL('../migrations/077-google-wbs.sql',import.meta.url),'utf8'));
    if (needsHistory)
      await client.query(await readFile(new URL('../migrations/078-svn-history-access.sql',import.meta.url),'utf8'));
    if (needsCompanyMail)
      await client.query(await readFile(new URL('../migrations/079-personal-company-mail.sql',import.meta.url),'utf8'));
    if (needsServices)
      await client.query(await readFile(new URL('../migrations/080-oauth-services.sql',import.meta.url),'utf8'));
    if (!(await client.query("SELECT to_regclass(current_schema() || '.reviewer_drive') AS tab")).rows[0].tab)
      await client.query(await readFile(new URL('../migrations/081-reviewer-drive.sql',import.meta.url),'utf8'));
    await client.query('ALTER TABLE user_acnt ADD COLUMN IF NOT EXISTS withdraw_until timestamptz');
    await client.query(`CREATE TABLE IF NOT EXISTS team_invite (
        id uuid PRIMARY KEY, recipient uuid NOT NULL REFERENCES user_acnt ON DELETE CASCADE,
        issuer uuid NOT NULL REFERENCES user_acnt ON DELETE CASCADE,
        space_id integer NOT NULL REFERENCES doc_space ON DELETE CASCADE,
        expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days', UNIQUE(recipient,space_id))`);
    if (!(await client.query("SELECT to_regclass(current_schema() || '.connection_handoff') AS tab")).rows[0].tab) {
      await client.query(`ALTER TABLE mcp_acs_tkn ADD COLUMN personal_naver_yn boolean NOT NULL DEFAULT false;
        CREATE TABLE connection_handoff (
          digest text PRIMARY KEY, grant_id uuid NOT NULL REFERENCES mcp_acs_tkn ON DELETE CASCADE,
          provider text NOT NULL, action text NOT NULL, expires_at timestamptz NOT NULL);
        CREATE INDEX handoff_expiry ON connection_handoff(expires_at);
        CREATE INDEX handoff_grant ON connection_handoff(grant_id)`);
    }
    if ((await client.query("SELECT 1 FROM pg_roles WHERE rolname='cibo_drive_scoped'")).rowCount) {
      await client.query('GRANT SELECT, DELETE ON team_invite TO cibo_drive_scoped');
      await client.query('GRANT SELECT, INSERT, DELETE ON connection_handoff TO cibo_drive_scoped');
    }
    await client.query(`UPDATE user_acnt SET oidc_issuer='https://accounts.google.com'
      WHERE oidc_issuer='https://user_acnt.google.com'`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
