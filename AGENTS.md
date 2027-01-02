# Cibo Drive

- Develop API changes in apps/rust-api. Keep the Node reference until behavior, schema upgrades and recovery have independent coverage.
- Preserve HTTP methods, response shapes, MCP names and input schemas. Keep web session checks and MCP scopes and AI folder restrictions separate.
- Run bash scripts/test-mac.command --native for native checks. Build @cibo/api before running node scripts/load/surface.mjs --application. Path parity alone does not prove compatibility.
- Use disposable local fixtures for integration and rollback. Never load production credentials into tests.
- Keep shared web types independent of preview components. Verify the static build with CIBO_STATIC_EXPORT=true npm run build -w @cibo/web.
- Keep Rust feature code and its SQL together under apps/rust-api/src/features. See notes for REST, MCP, service and repository boundaries. Preserve the separate session and AI scope policies.
- Keep Next routes in apps/web/app, feature code in src/features and reusable code in src/shared. Production modules may use only the configured demo interfaces. Never import fixtures from design-preview there.
- Run node scripts/check-structure.mjs and verify the static output with node scripts/check-web-preview.mjs. Check the preview separately with bash apps/web/design-preview/build.sh and node scripts/check-web-preview.mjs --preview. Rebuild production before packaging.
- Separate file moves from behavior changes. Do not change deployment resources, credentials or schema as part of a module move.
