# Finding a feature

The Rust application starts in `apps/rust-api/src/main.rs`. Server initialization lives in
`bootstrap.rs` and HTTP assembly in `app/mod.rs`. The binary also dispatches backup and
health commands. Shared state, sessions, storage and runtime are in `platform`. Background
processing lives in `workers`.

| Task | Rust under src/features | Web under src/features |
| --- | --- | --- |
| Team files, permissions, folders | team_drive, accounts | team-drive, settings |
| Personal providers and file transfers | personal_drive | personal-drive |
| Search and evidence | search, catalog, labels | search |
| Documents and notes | reader, notes | reader |
| Repository operations | svn, gitlab | svn, personal-drive |
| Mail | mail | mail |
| Authentication and tools | oauth, mcp, ai | workspace, settings |
| Backup administration | backup | settings |

For a note change, follow `notes/routes.rs` or `notes/mcp.rs` into `service.rs` and
`repo.rs`. MCP dispatch and protocol envelopes stay in `mcp/discovery.rs`. Preserve the
web and MCP tree filters separately. The service owns write validation and commit.
Other modules retain their existing handlers and crate-level imports where possible.
Use only the layers a feature needs. Update the reference exporters in
`apps/api/compat` when moving generated queries. Never change the Node oracle
to conceal a mismatch.

Next routes and static assets stay in `apps/web/app`. Shared components, localization,
theme, API and types live in `apps/web/src/shared`. The production TypeScript paths
resolve sample interfaces to disabled implementations. Only a preview build selects
the sample providers and documents. Both builds write to `apps/web/out`.

Run `npm run test:checks` and `npm run test:integration` with disposable infrastructure.
The Rust comparison workflow additionally checks database migration, authorization,
simulated providers, replacement, rollback and load. The existing extra GET on
`/api/knowledge-mcp` performs authentication before returning method-not-allowed.
The static cycle check permits the existing Node drive-db/root-access pair.
