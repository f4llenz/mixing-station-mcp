# Mixing Station MCP

TypeScript MCP server (stdio) for the Mixing Station app's HTTP/WebSocket API. See README.md for architecture and verified API notes.

## Rules

- Follow @AGENTS.md (in particular: no Claude credits in commit messages or PR bodies).

- **Keep README.md current.** Any change to tools, tool arguments, env vars, scripts, setup steps, safety behaviour or known limitations must update README.md in the same change (tools tables, configuration table, limitations, changelog).
- All parameter writes go through `Mixer.write()` in `src/mixer.ts` so validation, literal-enum handling, fade tracking, read-only mode and `MS_MAX_DELTA_DB` always apply. Don't call `client.setValue` from tools. Bulk operations (scene/snapshot/preset apply, connection changes) must call `mixer.assertWritable()` and take an `autoSnapshot` first.
- README "Compatibility" records the Mixing Station API version (`info.version` in `/openapi.json`) the server is current with. When adding support for a new API version, update that table and add a changelog entry naming the API version.
- The authoritative API reference is the OpenAPI spec the app serves at `http://localhost:8080/openapi.json`; the public docs and web explorer cover only part of it. Check it before concluding something isn't possible.
- Verify API behaviour against the running app (`curl http://localhost:8080/...`) rather than guessing; record new findings in README "API notes" and, where they're quirks, mirror them in `test/fake-mixing-station.ts`. The local test mixer is a demo SQ-6 in offline mode: take a snapshot before risky experiments and restore anything you change. Never disconnect or restart offline mode without a snapshot (the offline state is lost).

## Commands

- `npm run build`, `npm run typecheck`
- `npm test`: unit tests and fake-server tool tests (`test/fake-mixing-station.ts`)
- `npm run test:live`: against the real app at `MS_URL`; writes to a few parameters (see README), restores them, never disconnects
