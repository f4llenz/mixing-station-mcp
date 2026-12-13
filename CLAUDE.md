# Mixing Station MCP

TypeScript MCP server (stdio) for the Mixing Station app's HTTP/WebSocket API. See README.md for architecture and verified API notes.

## Rules

- **Keep README.md current.** Any change to tools, tool arguments, env vars, scripts, setup steps, safety behaviour or known limitations must update README.md in the same change (tools tables, configuration table, limitations, changelog).
- All writes to the mixer go through `Mixer.write()` in `src/mixer.ts` so validation, read-only mode and `MS_MAX_DELTA_DB` always apply. Don't call `client.setValue` from tools.
- Verify API behaviour against the running app (`curl http://localhost:8080/...`) rather than guessing; record new findings in README "API notes". The local test mixer is a demo SQ-6. Restore anything you change.

## Commands

- `npm run build`, `npm run typecheck`
- `npm test`: unit tests and fake-server tool tests (`test/fake-mixing-station.ts`)
- `npm run test:live`: against the real app at `MS_URL`; writes to Input 1 and restores it
