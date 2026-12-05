# OpenClaw

Run `notion-agent-memory init` on the machine that will run the memory server. Both connection modes use that server's Notion configuration and SQLite index.

## Local stdio

On the OpenClaw Gateway host, preview the config with `notion-agent-memory connect openclaw`, then run `notion-agent-memory connect openclaw --apply` to install it. For a manual setup, merge the following entry into `mcp.servers` in the active OpenClaw configuration. Replace each example path with an absolute path on the Gateway host.

```json
{
  "mcp": {
    "servers": {
      "notion-agent-memory": {
        "command": "/absolute/path/to/node",
        "args": [
          "--",
          "/absolute/path/to/notion-agent-memory/dist/index.js",
          "serve",
          "--transport",
          "stdio",
          "--env-file",
          "/absolute/path/to/private/.env"
        ]
      }
    }
  }
}
```

## Shared Streamable HTTP daemon

Add `KB_TRANSPORT=http` to the daemon's private env file and set `KB_HTTP_AUTH_TOKEN` to a separate randomly generated bearer token. Start the daemon with the same source and cache that the agents should share.

```sh
notion-agent-memory serve --transport http --env-file /absolute/path/to/daemon.env
```

For a Gateway on the same machine, use the loopback endpoint below. Make `KB_HTTP_AUTH_TOKEN` available in the Gateway environment so OpenClaw can expand the header. For a Gateway on another machine, use your daemon's reachable HTTPS endpoint and configure its public origin. [Daemon configuration](../../docs/NOTION.md)

```json
{
  "mcp": {
    "servers": {
      "notion-agent-memory": {
        "url": "http://127.0.0.1:8787/mcp",
        "transport": "streamable-http",
        "headers": { "Authorization": "Bearer ${KB_HTTP_AUTH_TOKEN}" }
      }
    }
  }
}
```

Run `openclaw mcp doctor notion-agent-memory --probe` to verify discovery, then call `kb_status` in a session and confirm the data source and indexed page count. [OpenClaw MCP configuration](https://docs.openclaw.ai/tools/mcp)
