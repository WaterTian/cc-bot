**主会话优先级（main-busy 锁）完整机制** —— poll.js 如何在主窗口忙时让路：锁 / 孤儿锁 / 降级 / dead 自愈的判定、占位策略、关键不变式、hook 注册位置。群里问「刚才为什么没回 / 占位刷屏」，或 `events.log` 出现 `main-busy-lock-expired-*` 时读。

> 以下各节从 SKILL.md 原样移入，未改写；文中的 § 引用都指 SKILL.md 的章节。 唯一改动：机制 1 的 `Stop` 一行按 `runtime/main-busy.js` 更正为「只删锁」。下文「不 emit、Stop 后补 emit」描述的是 polling 模式；push 模式（slack / lark `im.transport='push'`）忙时照样 emit，见 SKILL.md §主会话优先级。

### 主会话优先级（v0.1.6+）

**目标**：CC 主窗口的对话任务不被群消息打断。90% 场景是群里单用户对话，slot 级并发实际走不满，但"主窗口正在改代码，群里发消息立刻插队打断"是真实痛点。

**"主窗口对话"的精确定义**：
- 概念上指**开发人员在 CC 主窗口主动键入**的 prompt（人类对话）
- 实现上**以 CC `UserPromptSubmit` hook fire 为准**（CC 不区分 prompt 来源）—— `/loop` / `ScheduleWakeup` / `CronCreate` / `RemoteTrigger` / `claude -p` / Task/subagent 完成（bug #16952 假 fire）等自动场景也会触发锁，一视同仁
- Monitor 事件注入（群消息 push 路径）**不走** `UserPromptSubmit`，不会自锁

**这不是 bug，是设计**：主会话是单线程，上述"自动任务"场景下主会话本就被占用，群消息 emit 过去也没法响应。锁只是把"主会话忙没理你"变成群里显式占位（从 30 条文案池随机一条，详见 `runtime/poll.js` `BUSY_PLACEHOLDERS`），体验更好不更差。

**机制**（poll.js 层拦截，主会话无感知）：

1. CC hook 注册在 `~/.claude/settings.json`（由 `/cc-bot:setup` Stage E step 8 幂等注入）：
   - `UserPromptSubmit` → `node ${CLAUDE_PLUGIN_ROOT}/runtime/main-busy.js lock` 写 `.cc-bot/runtime/main-busy.lock`
   - `Stop` → `node ${CLAUDE_PLUGIN_ROOT}/runtime/main-busy.js unlock` 只删锁（`main-busy.lock`），不删通知标志（见下方「关键不变式」）
2. poll.js 每 tick 开头 `checkMainBusy()` 返回 `{ busy, degraded, lockTs }`：
   - 锁存在 + 未过期 → **仍 fetch 但不 emit**（消息不进主会话事件队列）；按下方占位策略决定是否发占位
   - 锁存在 + 过期（> 10min）→ 查 `hud-stdin.json` 心跳：
	     - 心跳新鲜（< 5min）→ **孤儿锁**（Stop 漏 fire 或 unlock 失败），安全清锁 + 恢复 emit；写 `events.log` `BOT_WARN|main-busy-lock-expired-orphan`
	     - 心跳陈旧/缺失（≥ 5min 但 < 15min）→ **降级模式**（主会话极可能卡在 `AskUserQuestion` 等阻塞交互）：锁不删、不 emit、保持 busy（`degraded=true`）；写 `events.log` `BOT_ERROR|main-busy-lock-expired-degraded`。Stop 触发后正常解锁恢复
	     - 心跳停更 ≥ 15min（或缺失 + lock 逾期 ≥ 15min）→ **dead 自愈**（主会话进程真死，issue #20）：force-clear 锁恢复 emit；写 `events.log` `BOT_WARN|main-busy-lock-expired-dead-cleared`。AskUserQuestion 阻塞时 statusline 仍更新，不会误命中此分支
   - 锁不存在 → 正常 emit NEW_MSG

   **占位策略**（v0.1.19+，分层语义，issue #6 #7 一并解）：
   - `profile.im.busy_placeholder === false` → 全关 opt-out（普通态 + 降级态都不发）
   - **普通忙碌**：`per-lock dedup` — 同一 lock acquisition（同 `lockTs`）至多发 1 条；外加 5min 全局节流兜底，防 hook 高频 lock churn（多 turn 密集时 issue #6 的场景）击穿 per-lock dedup
   - **降级模式**：5min 周期心跳续发，保留卡死场景的"还活着"信号（v0.1.15 设计，issue #1）
3. 主会话响应完（Stop）→ 锁删除 → 下一 tick（≤ 1 个 polling 间隔，默认 60s）恢复正常 fetch，积压消息通过 `poll.emitted` 去重机制补 emit，不会丢

**为何 hook 走 `~/.claude/settings.json` 而不是 plugin `hooks.json`**：CC bug #10225 — plugin 声明的 `UserPromptSubmit` hook 完全不 fire。`main-busy.js` 自带"非 cc-bot 项目 silent skip"（检查 `.cc-bot/` 存在），全局注册对其他项目无副作用。

**主会话做什么**：什么都不用做。本机制完全由 poll.js + hook 脚本自主运转，不改 agents.json、不改 §消息调度 主流程。主会话只需知道：群消息静默不是丢了，是主窗口占用期间被主动延迟，Stop 后会补 emit。

**关键不变式**：
- 锁期间 poll.js **不 append poll.emitted**（v0.1.6+），改写 `poll.busy-held`（v0.1.20+）；解锁后下一 tick 从 `poll.busy-held` 重 emit，绕过 `<= lastTime` 过滤防主会话越过 state 时静默丢（issue #9）
- `main-busy-notified.flag` 是**全局占位发送时间戳**（v0.1.16+），与 lock 生命周期解耦；`unlock` 不再删它（删了会导致下一次新 lock 立刻又发占位 → issue #6 多 turn 刷屏）。per-lock 去重独立用 `lockTs` 进程内变量
- `state.last_processed_time` 只由主会话推进；poll.js 不动它（推进纪律见 §最高优先级规则 2）
- `poll.busy-held` 释放 emit 时若 `ct <= lastTime`，poll.js 写 `BOT_WARN|busy-held-late-release`，表示主会话可能已通过 fetch-before-reply 处理过；重复 emit 由主会话端 dedup（见 §最高优先级规则 2 "NEW_MSG 去重"）

**测试 caveat**：`!` 前缀 bash 命令 UserPromptSubmit / Stop 毫秒级 fire，跨不了 poll tick（默认 60s），会漏测。测本机制用真实 Claude prompt（≥ 1 个 tick 的输出）。
