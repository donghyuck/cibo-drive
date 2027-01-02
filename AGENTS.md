# Cibo Drive

- Develop API changes in apps/rust-api. Keep the Node reference until behavior, schema upgrades and recovery have independent coverage.
- Preserve HTTP methods, response shapes, MCP names and input schemas. Keep web session checks and MCP scopes and AI folder restrictions separate.
- Run bash scripts/test-mac.command --native for native checks. Build @cibo/api before running node scripts/load/surface.mjs --application. Path parity alone does not prove compatibility.
- Use disposable local fixtures for integration and rollback. Never load production credentials into tests.
- Keep shared web types independent of preview components. Verify the static build with CIBO_STATIC_EXPORT=true npm run build -w @cibo/web.
