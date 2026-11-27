# Installation

Use the pinned Node.js version in `.nvmrc`. Install the locked dependencies and build the server with `npm ci --ignore-scripts` and `npm run build`.

## Configure a local MCP client

In your MCP client's stdio configuration, use the absolute path to the Node.js executable as the command and the absolute path to `dist/index.js` as its only argument. Set the environment in your local service or the client's secret configuration. The server reads its process environment. `.env.example` lists the configuration names for reference.

| Variable                | Value                                                                    |
| ----------------------- | ------------------------------------------------------------------------ |
| `NOTION_TOKEN`          | The token for your dedicated Notion integration.                         |
| `NOTION_ROOT_ID`        | The parent page UUID.                                                    |
| `NOTION_DATA_SOURCE_ID` | The data source UUID within the database under the parent page.          |
| `MEMORY_CACHE_PATH`     | An absolute path to a private SQLite file. Use one path per client.      |
| `MEMORY_TTL_SECONDS`    | An integer from 1 to 3600. Default 600.                                  |
| `MEMORY_TRANSPORT`      | `stdio`, the default.                                                    |
| `MEMORY_ENABLE_WRITES`  | `false` by default. See [operations](OPERATIONS.md) for authority setup. |

Provide all three Notion settings together after completing [Notion setup](NOTION.md). Set file permissions on the data directory for the account that runs the server. The default cache path is `.local/share/notion-memory-mcp/cache.sqlite` under that account's home directory.

Start the MCP client and invoke `memory_status` to check the configuration. Then call `refresh_memory` followed by `search_memory` or `get_memory`. A process started with all three Notion settings unset can complete a stdio handshake and return its configuration status without credentials.
