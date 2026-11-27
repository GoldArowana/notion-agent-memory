# Notion setup

1. Create a dedicated parent page and a database whose direct parent is that page. Configure the database's data source with the properties below.
2. Create an internal integration with read access. Grant it access to the parent page and its descendants. Limit the integration to the intended workspace content.
3. Supply the parent page UUID and the actual data source UUID through `NOTION_ROOT_ID` and `NOTION_DATA_SOURCE_ID`. Get the data source UUID from the database's data source metadata. Keep `NOTION_TOKEN` in the local integration configuration.
4. Start with `MEMORY_ENABLE_WRITES=false` and call `memory_status` and `refresh_memory`. The service verifies that the data source belongs to the database directly under the configured parent page.

| Property              | Notion type  | Value or purpose                       |
| --------------------- | ------------ | -------------------------------------- |
| Name                  | title        | Record title.                          |
| Type                  | select       | `fact` or `inference`.                 |
| Scope                 | rich_text    | Logical search grouping.               |
| Tags                  | multi_select | Search tags.                           |
| Source                | rich_text    | Source reference or description.       |
| Status                | select       | `active`, `updating`, or `archived`.   |
| SchemaVersion         | number       | `1`.                                   |
| OperationId           | rich_text    | Most recent operation UUID.            |
| OperationHash         | rich_text    | Most recent normalized request digest. |
| CreationOperationId   | rich_text    | Immutable creation operation UUID.     |
| CreationOperationHash | rich_text    | Immutable creation request digest.     |

Use the property names and types exactly as shown. A readable active record has a title, a scope, a supported type, schema version 1, and a non-empty supported Markdown body. The operation properties are maintained by the writer. Use a separate test source when validating changes to the data model or write permissions.
