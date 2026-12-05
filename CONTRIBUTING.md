# Contributing to Notion Agent Memory

Thank you for helping make local AI harnesses remember user and project context cleanly!

## Prerequisites

- **Node.js `>= 24.22.1`** (matches `.nvmrc` and CI; uses built-in `node:sqlite` and `node:test`).
- **Keep runtime dependencies minimal.** Production runtime currently depends only on `@modelcontextprotocol/server` and `zod`. Avoid adding runtime packages unless strictly justified.

## Local Development Workflow

```sh
git clone https://github.com/GoldArowana/notion-agent-memory.git
cd notion-agent-memory
npm ci
npm run check
npm run demo
```

`npm run check` runs:

1. Strict TypeScript compilation (`tsc --noEmit && tsc -p tsconfig.scripts.json`)
2. Prettier formatting verification (`prettier --check .`)
3. Build + full cross-platform test suite (`node --test "test/**/*.test.mjs"`)

Format changes before committing:

```sh
npm run format
```

## Good First Contributions

- **New AI Harness connectors** in `src/cli/connect.ts` and `integrations/` (with safe preview + idempotent `--apply` tests).
- **Starter memory templates** in `templates/starter-memories/` for additional workflows (researchers, founders, ops engineers).
- **Documentation & translations** improving onboarding clarity.
- **Bug fixes & edge-case tests** for Notion block types, multilingual tokenization, or hook output formats.

## Pull Request Checklist

- All existing and new tests pass with `npm run check` (zero skips, zero failures).
- No live Notion credentials, private `.env` files, or personal data in commits or test fixtures.
- Existing CLI and MCP backward compatibility is preserved (`node dist/index.js` and `node dist/index.js --sync-worker`).
