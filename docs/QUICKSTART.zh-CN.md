# 中文快速上手：60 秒给你的本地 AI 装上 Notion 长期记忆

每次新开 Claude Code、Codex 或 Cursor 会话，AI 都会忘掉你的个人偏好、架构决策和踩过的坑。用 **Notion Agent Memory**，你在 Notion 里随时看、随时改，本地 AI 工具启动时毫秒级自动加载你的完整上下文。

## 1. 10 秒离线体验（无需 Notion 账号或 API 密钥）

需要 **Node.js 24.22.1+**。在本地克隆并运行内置演示：

```sh
git clone https://github.com/GoldArowana/notion-agent-memory.git
cd notion-agent-memory
npm ci
npm run demo
```

演示会在半秒内跑通完整闭环：

- **启动自动拼装上下文**：全局用户核心画像 + `catalog` 项目核心约束 + 到期提醒（3.8 ms，严格控制在 Token 预算内）。
- **时间旅行与决策替代**：同样搜索 `MySQL`，查今天自动指向替代后的 **PostgreSQL**，查 `2023-01-01` 则精准返回当年使用 **MySQL** 的原文和 Notion 块链接。
- **提示词注入防火墙**：外部剪藏里的恶意指令被自动转义包裹在 `<untrusted_external_memory>` 标签内并附带安全告警。

## 2. 60 秒接入你自己的 Notion

先构建并把命令行链接到全局（如果不想全局 link，把下面 `notion-agent-memory` 换成 `node -- dist/index.js`）：

```sh
npm run build
npm link
```

在 [Notion Integrations](https://www.notion.so/profile/integrations) 创建内部集成，并在目标 Notion 根页面右上角通过 `Share → Connections` 授权，然后运行向导：

```sh
notion-agent-memory init --root "https://www.notion.so/你的根页面链接..." --seed-profile
```

向导会自动创建 **Memories**、**Media & Sources**、**Entities & Triggers** 三张关联表，生成 3 篇可直接编辑的个人核心画像模板页，把加密配置写入 `~/.notion-agent-memory/.env`，并建好本地 SQLite 索引。

## 3. 一键接入本地 AI Harness

```sh
# Claude Code（MCP + SessionStart 自动注入 Hook）
notion-agent-memory connect claude-code --apply

# OpenAI Codex CLI / Desktop（安全合并 config.toml + AGENTS.md 规则）
notion-agent-memory connect codex --with-rules --apply

# Cursor（.cursor/mcp.json + .cursor/rules/notion-memory.mdc）
notion-agent-memory connect cursor --project --apply

# 也支持 windsurf / antigravity / claude-desktop / openclaw / generic
notion-agent-memory connect all

# 一键体检
notion-agent-memory doctor
```

## 4. 在任意仓库立刻验证

```sh
notion-agent-memory context --auto-scope
notion-agent-memory remember "回答尽量简洁，先给结论再给细节" --tier core --scope global
notion-agent-memory recall "数据库" --auto-scope
```

需要多客户端或多设备共用同一份记忆，可切换 `KB_TRANSPORT=http` 运行带 Bearer 鉴权的共享守护进程。更多细节见 [中文主页](../README.zh-CN.md) · [Harness 接入指南（英文）](HARNESS.md) · [Notion 配置与 HTTP 服务（英文）](NOTION.md)。
