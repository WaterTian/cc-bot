**架构参考** —— SKILL.md §架构 的按需部分：self-poll 模式细节、IM Adapter 层、HTTP 轮询 / push 传输的取舍、@他人消息过滤规则。排查「消息没推到主会话 / @ 了不回」，或要改 `polling_mode` / `im.transport` / `im.bot_open_id` 时读。

> 以下各节从 SKILL.md 原样移入，未改写；文中的 § 引用都指 SKILL.md 的章节。 self-poll 一节开头的「上面」指 SKILL.md §架构 的 monitor 模式示意图。

### self-poll 模式（弱 agentic 端点替代，`profile.polling_mode = 'self-poll'`）

上面是默认 **monitor 模式**（官方 Claude）。弱 agentic 端点（如 DeepSeek 经 Anthropic 兼容端点）**不会 ToolSearch 加载 deferred 的 `Monitor` 工具、退回 Bash 后台进程而 stdout 不唤醒主会话** → 群消息收不到。此时改用 **self-poll 模式**：

```
主会话 ── /loop <interval>（固定间隔，harness 驱动）── 每轮跑 /cc-bot:poll-once
                                                     └─ node poll.js --once（拉一次 + 去重/＠过滤，输出 NEW_MSG 后退出）
                                                     └─ 主会话逐条 lark-cli 回群 + 推进 state
```

- 全程主会话**主动调常驻工具**（Bash + lark-cli + /loop），不碰 Monitor / notification / ToolSearch —— 绕开弱端点死结。
- 启动见 `/cc-bot:start` self-poll 分支（不开 Monitor，发完通知后 `/loop <self_poll_interval，缺省 3m> /cc-bot:poll-once`）；单轮逻辑见 `/cc-bot:poll-once`。
- **代价**：轮询驱动，无消息时空转也耗 token（vs monitor 事件驱动空闲零消耗）；DeepSeek 端点 prompt 缓存失效（`cache_control` ignored），每轮全量 input。间隔越大越省，项目助手 3~5m 延迟可接受。
- 停止：`/cc-bot:stop` —— `CronDelete` 掉 /loop 建的 cron 任务（id 在 start 那轮 /loop 的输出里，拿不到就 `CronList` 找命令含 `/cc-bot:poll-once` 的）+ `paused=true` 双保险（poll-once 读到 paused 立即返回不处理）。
- **默认 monitor，仅显式配 self-poll 才走这套。**

**IM Adapter 层**：`adapters/base.js` 定义接口（`listRecentMessages` / `sendText` / `sendImage` / `downloadResource` / `getUser` / `addReaction`，push 模式再加 `startListening` / `stopListening`），已有 `adapters/lark.js`（飞书，包 `lark-cli`）和 `adapters/slack.js`（Socket Mode）；`adapters/factory.js` 按 `profile.im.type` 实例化，poll.js 与 permission-bridge 共用。加企业微信 / 钉钉等只需新增 adapter 文件 + factory 分支 + profile 里改 `im.type`。

**为什么默认 HTTP 短连接**：WebSocket 长连接在 Clash/Verge 等 vpn 代理下曾被静默断流，`LARK_CLI_NO_PROXY=1` 对 WS 客户端无效；HTTP 短连接走代理稳定。v0.1.49+ `im.transport='push'` 可 opt-in 事件长连接（不计飞书配额、实时），poll.js 配 `push_reconcile_interval_ms`（默认 5min）校对轮询兜住该坑；长连接起不来 / 不可恢复自动回落 polling 并打 `BOT_INFO|poll.js|push-fallback|<原因>`，主会话看到此行**无需动作**（服务未中断），doctor §3.6 可查原因。一个 bot app 全局只能一条事件总线，多机共用 app 时只能一台开 push。

### @他人消息过滤（v0.1.10+）

群里有多人时，成员间 @ 来 @ 去与 bot 无关，不应打扰主会话。poll.js 在 emit 前判定：

| 消息 mentions 字段 | profile.im.bot_open_id 配了 | 行为 |
|---|---|---|
| 空 / 不存在 | — | 正常 emit |
| 非空，含 bot_open_id | ✅ | 正常 emit（@ bot 自己） |
| 非空，不含 bot_open_id | ✅ | skip emit + append emitted（@ 他人） |
| 非空 | ❌ 未配 | **保守模式**：一律 skip + append emitted（含 @ bot 也忽略） |

**保守模式**：未配 `im.bot_open_id` 时，群里任何 @ 一律不响应。这符合"@他人不搭理"的纯降噪诉求；副作用是 @ bot 也会被忽略，用户用自然语言无 @ 即可触发 bot。

**精准模式**：在 `.cc-bot/profiles/active.json` 的 `im.bot_open_id` 填 bot 应用的 open_id（`ou_xxx` 形式）。拿法：让群里任意成员发一条 `@<bot 名> hi`，`lark-cli im +chat-messages-list --as bot --chat-id <chat_id> --page-size 5 --sort desc` 取那条的 `mentions[]` 里 key 为 bot 名的 `id.open_id`（bot 自己发的消息 `sender.id` 是 `cli_` 应用 id，**反查不到** ou_）。

被过滤的消息直接进 `poll.emitted` 视为已处理，不会跨 tick 重判。
