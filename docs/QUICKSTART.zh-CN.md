# 给 Codex 和 Claude Code 试用共享记忆

一个项目从 MySQL 迁到了 PostgreSQL。下次开新会话，你习惯性地搜「MySQL」，还能查到最新决策吗？如果问的是迁移前的情况，又会得到哪个答案？

## 在本机跑一次

安装 Node.js 24.22.1 或更高版本，然后运行以下命令。演示会自动构建，无需 Notion 账号或模型 API 密钥。

```sh
git clone https://github.com/GoldArowana/notion-agent-memory.git
cd notion-agent-memory
npm ci
npm run demo
```

第一个 MCP 会话记录项目使用 MySQL，随后把决策更新为 PostgreSQL。它退出后，第二个只读会话通过标准输入输出（stdio）调用 `memory_recall` 搜索同一个词，再用 `memory_expand` 读回原文。

| 搜索词 | 查询时间   | 读回的决策                       |
| ------ | ---------- | -------------------------------- |
| MySQL  | 今天       | 使用 PostgreSQL 处理库存事务更新 |
| MySQL  | 2023-01-01 | 当时使用 MySQL                   |

终端还会打印每个答案对应的原文和样例块 ID。两个会话共用一个临时 SQLite 索引，Notion 数据由本机模拟，演示结束后会清理。

## 接到自己的 Notion

把目标页面共享给你的 Notion 集成，然后连接 Codex 或 Claude Code。首次连接后调用 `kb_sync` 建立索引，再开一个会话，就可以按项目查询已有决策。[启动与客户端配置（英文）](../README.md#run-the-server) · [Notion 权限和数据源设置（英文）](NOTION.md#configure-access)

如果希望 Codex 和 Claude Code 同时使用同一份记忆，可以让两个客户端连接同一个带身份验证的 HTTP 服务。[多客户端配置（英文）](NOTION.md#unified-http-daemon-for-shared-clients)
