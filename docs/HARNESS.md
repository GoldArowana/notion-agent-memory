# Connect a harness to Notion memory

Run `notion-agent-memory init` to select your Notion source and warm the local index. To start with editable profile pages, run `notion-agent-memory init --seed-profile` and fill them in under **Memories**. For an existing private env file, pass its absolute path with `--env-file` when connecting the client.

Setup saves credentials to `~/.notion-agent-memory/.env` by default. To create a new file elsewhere, use `notion-agent-memory init -- --env-file /absolute/path/to/private.env`. The first `--` ends Node's startup option scan so the wizard can create the file. For a direct Node invocation, use `node -- dist/index.js init --env-file /absolute/path/to/private.env`.

```sh
notion-agent-memory connect claude-code
notion-agent-memory connect claude-code --apply
notion-agent-memory context --auto-scope
```

The preview lists target files and entries. Applying the configuration uses absolute paths to Node, the CLI, and the env file. Existing files that need edits receive a backup. Start a fresh harness session and call `kb_status` to verify the data source and index. Use `notion-agent-memory doctor --offline` to inspect local setup or `notion-agent-memory doctor` to also check Notion connectivity.

## Client setup

Run the command for the client you use. For a preview, omit `--apply`.

| Client         | Command                                                     | Where to look                                                                                                          |
| -------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Claude Code    | `notion-agent-memory connect claude-code --project --apply` | Project `.mcp.json` and the SessionStart hook in `.claude/settings.json`. Omit `--project` for user-wide registration. |
| Codex          | `notion-agent-memory connect codex --with-rules --apply`    | `[mcp_servers.notion_agent_memory]` in `~/.codex/config.toml`. The preview shows the target for agent instructions.    |
| Cursor         | `notion-agent-memory connect cursor --project --apply`      | `.cursor/mcp.json` and `.cursor/rules/notion-memory.mdc` in this repository.                                           |
| Windsurf       | `notion-agent-memory connect windsurf --apply`              | The `notion-agent-memory` entry in Cascade's MCP configuration.                                                        |
| Antigravity    | `notion-agent-memory connect antigravity --apply`           | The `notion-agent-memory` entry in the MCP configuration shown by the preview.                                         |
| Claude Desktop | `notion-agent-memory connect claude-desktop --apply`        | The platform-specific `claude_desktop_config.json`. Restart the app to launch the server.                              |
| OpenClaw       | `notion-agent-memory connect openclaw --apply`              | The `mcp.servers` entry in OpenClaw's configuration.                                                                   |

Use `notion-agent-memory connect generic` to get a stdio example for another host. `connect all` previews the entire set. The integration kit includes editable [Claude Code instructions](../integrations/claude-code/CLAUDE.memory.md), [Codex instructions](../integrations/codex/AGENTS.memory.md), [Cursor rules](../integrations/cursor/notion-memory.mdc), and [OpenClaw stdio and HTTP examples](../integrations/openclaw/README.md).

## SessionStart hooks and project scope

Claude Code's hook invokes `context --auto-scope --sync-if-stale --format claude-hook`. The CLI writes one JSON object to stdout with `hookSpecificOutput.hookEventName` set to `SessionStart` and the compiled brief in `additionalContext`. An empty cache produces a short setup note. Use `--no-hooks` when connecting Claude Code if the harness already provides context. [Hook settings example](../integrations/claude-code/settings.hooks.example.json)

To give a repository a stable scope across clones and renames, place this file at its root as `.notion-memory.json`.

```json
{ "scope": "catalog" }
```

From the working directory, `--auto-scope` uses the nearest scope file up to the repository root. Its fallbacks, in order, are the Git origin repository name, repository directory name, and working directory name. Inferred names are normalized. Supply `--scope catalog` to choose explicitly or `--cwd` to point a hook at a specific checkout.

```sh
notion-agent-memory context --auto-scope --query "database migration" --max-tokens 1200
notion-agent-memory context --scope catalog --context-query "release checklist" --format json
```

`--query` adds relevant evidence with citations. `--context-query` checks for matching reminders. The default brief includes global core and project context with a 2,000-token budget. Use `--no-global` for a project-only core selection. The default Markdown output reads the local cache. `--sync-if-stale` requests a bounded refresh and can fall back to cached evidence when offline. JSON includes budget statistics and citations. XML wraps the brief for harnesses that accept a tagged context field.

## MCP tools, resources, and prompts

Generated MCP connections run `serve --transport stdio`, including when the selected env file configures a shared HTTP daemon. In that case the daemon retains its webhook listener. Connections use the file's `KB_TOOLSET` or default to `memory` if it is unset. To override the file for one harness, pass `--toolset` to `connect`.

The `memory` catalog exposes `kb_status`, `kb_sync`, `memory_bootstrap`, `memory_recall`, and `memory_expand`. With writes enabled, it also exposes `memory_remember`, `memory_supersede`, and `memory_arm_trigger`. Select `minimal` for the read and sync tools or `full` for the complete knowledge and media catalog.

| Resource                   | Content                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `memory://profile`         | Global core profile and preferences.                                                                                |
| `memory://context`         | Global session brief.                                                                                               |
| `memory://context/catalog` | Project brief with global core. Encode the scope as one URI path segment, e.g. `memory://context/engine%2Frelease`. |
| `memory://status`          | Service and index diagnostics as JSON.                                                                              |

In a host with MCP prompt support, invoke `load-user-context` with optional `scope`, `task`, and `max_tokens` to load a task-specific brief. Invoke `save-session-memory` with optional `scope` and `summary` to review durable additions or corrections. Saving a change requires the user's authorization and enabled writes. The same procedure is available as a [cross-harness agent skill](../skills/notion-agent-memory/SKILL.md).
