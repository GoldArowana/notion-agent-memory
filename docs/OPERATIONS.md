# Operations

## Local state

Each front-end process uses a distinct absolute `MEMORY_CACHE_PATH`. Use a private, durable local filesystem and restrict access to the operating-system account that runs the server. SQLite ownership prevents two servers from adopting the same cache. Attaching the same integration to several clients shares the content in the configured Notion source.

The cache binds to the source IDs and integration credential. A full refresh validates the content, replaces the snapshot transactionally, and returns coverage and freshness information. Check `stale`, `degraded`, and any quarantined record count when interpreting the result.

## Writer authority

An authorized write uses a single writer authority. The program supports Linux with `/usr/bin/flock` for the authority's exclusive operating-system lock. Use the integration's authorized insert and update capabilities on the dedicated test source before handling production records.

On the MCP client, set `MEMORY_ENABLE_WRITES=true`, `MEMORY_WRITER_AUTHORITY_ID` to a stable identifier, and `MEMORY_WRITER_COMMAND` to a JSON array containing the absolute path to a trusted launcher and its arguments. The launcher runs `node dist/write/coordinator-main.js` under the authority account, with `MEMORY_ENABLE_WRITES=true` and the same authority ID and source IDs. It supplies the authority credential privately, sets a separate absolute `MEMORY_CACHE_PATH` for its durable journal, and clears `MEMORY_WRITER_COMMAND` in the authority process. The launcher should expose the coordinator's stdin and stdout to the client without placing credentials in the command line or logs.

The coordinator binds each request to the root, data source, authority identity, origin, operation UUID, and request digest. It prepares the pending operation and exact request body in one database transaction before attempting the corresponding remote change. Notion revisions provide an optimistic write check.

## Failure recovery

Treat an uncertain result as an operation that requires reconciliation. Record its UUID and exact original request, then check that same operation against the original authority journal, caller identity, and verified remote state. Treat pages in `updating` as pending operations. Preserve the operation journal, request archive, and lock ownership during recovery.

Back up the durable authority database alongside its matching original request files. Test recovery in an isolated directory using the captured files. A cache rebuild only clears indexed snapshots. Use `node dist/index.js --rebuild-cache` under the original account after stopping the active process and checking the configured path.
