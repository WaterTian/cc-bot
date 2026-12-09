**运行时文件参考** —— `.cc-bot/runtime/` 下全部文件的用途表，以及 `agents.json` 的格式。读 / 改 / 清任何运行时文件之前，或排查状态异常时读。

> 以下各节从 SKILL.md 原样移入，未改写；文中的 § 引用都指 SKILL.md 的章节。

## 运行时文件

| 文件 | 用途 |
|------|------|
| `.cc-bot/profiles/active.json` | 当前激活的项目配置（启动时必读） |
| `.cc-bot/runtime/state.json` | 运行时状态（paused / last_processed_time / pending_confirm / monitor_task_id） |
| `.cc-bot/runtime/poll.pid` | poll.js 单例锁 pid 文件（启动时写入，退出时清理） |
| `.cc-bot/runtime/poll.emitted` | 已推送 message_id 去重表（最近 200 条） |
| `.cc-bot/runtime/hud-stdin.json` | HUD 数据（**cc-bot 的 statusline shim** `runtime/statusline.js` 每次状态栏刷新落盘，setup Stage E step 7 注册；cc-hud 只是渲染器） |
| `.cc-bot/runtime/agents.json` | 多 agent 调度 registry（running / queue / version；缺失自动建空态，**重启不自动清**，详见 §消息调度） |
| `.cc-bot/runtime/main-busy.lock` | 主会话忙碌锁（CC UserPromptSubmit 写 / Stop 删；poll.js 读；10min 过期自动清，详见 §主会话优先级） |
| `.cc-bot/runtime/main-busy-notified.flag` | 群占位消息全局节流时间戳（v0.1.16+：mtimeMs = 上次发占位时刻；与 lock 生命周期解耦，unlock 不再清；详见 §主会话优先级 占位策略） |
| `.cc-bot/runtime/poll.busy-held` | busy 期间 hold 的 msg id（v0.1.20+，issue #9 修复）：JSON `{id: {ts}}`；主窗口忙时新消息进此表不 emit，下一 tick 绕过 lastTime 过滤直到 emit 成功；10min TTL 兜底清理 |
| `.cc-bot/runtime/quota-notified.json` | 额度预警去重表（v0.1.47+）：`{five_hour:{resets_at, sent[], pending_recovered}}`，`resets_at` 当窗口键，窗口一滚自动清零 |
| `.cc-bot/runtime/poll.cursors.json` | 多群每群游标（v0.1.51+，仅 `im.chat_ids` 非空时存在）：`{chatId: epochMs}`，poll.js emit 时推进；新群以全局 `last_processed_time` 起步 |
| `.cc-bot/runtime/poll.reacted` | busy 期间已打过 reaction 的 msg id（v0.1.21+，防重打） |
| `.cc-bot/runtime/permission-bridge.json` | 权限桥待决 / 近期去重表（v0.1.49+）：`{pending:[{id,deadline,tool}], recent:[]}`；poll.js 据 pending 跳过管理员的授权回复 |
| `.cc-bot/runtime/group-bot-switch.tripwire` | 群消息触发开关词的闸门记录（issue #18）；start / stop 预检读到 60s 内的记录即拒绝 |
| `.cc-bot/runtime/last-startup-error.json` | poll.js 上次启动失败记录（撞活 pid）；成功取锁即清 |
| `.cc-bot/runtime/stream-<msg_id>.json` / `todo-bridge-<id>.json` | 流式卡片 / todo 镜像的任务级状态文件；任务结束不自动删（体积小，可定期清） |
| `.cc-bot/runtime/events.log` | 诊断日志（polling 架构下常规不写；写入场景：`BOT_ERROR` / `BOT_WARN` / `BOT_INFO` 级事件 —— stdout 不可写退出、锁过期清理、额度预警、假死告警、push 回落 / 断流、超时 sweep、权限桥审计、多群某群拉取失败、未捕获异常；`im.debug=true` 再加每 tick `BOT_DEBUG`） |

### agents.json 格式

```json
{
  "version": 7,
  "slots_max": 3,
  "running": [
    {
      "id": "agent_<msg_id>",
      "msg_id": "om_xxx",
      "user_name": "A",
      "user_open_id": "ou_xxx",
      "intent": "fix_login_bug",
      "tags": ["write:src/auth", "net:push"],
      "started_at": "2026-04-22T10:00:00Z",
      "started_at_ms": 1776852000000,
      "subagent_count": 1
    }
  ],
  "queue": [
    {
      "msg_id": "om_yyy",
      "user_name": "B",
      "user_open_id": "ou_yyy",
      "intent": "refactor_auth",
      "tags": ["write:src/auth"],
      "queued_at": "2026-04-22T10:01:00Z",
      "reason": "conflict:write:src/auth"
    }
  ]
}
```

文件读写由 `runtime/dispatch.js` 接管（v0.1.25+，主会话不直接 Edit；`version` 字段是 CAS 计数，别手改），缺失自动建空态。**重启 bot 不会自动清 registry**：上一会话残留的 `running` 会继续占 slot / 触发同 user 串行，`/cc-bot:doctor` §3 会提示；确认没有 worker 在跑时 `node dispatch.js ls --project <root>` 看一眼后 `rm .cc-bot/runtime/agents.json` 即可（下次自动建空态）。

**字段格式规范**：
- `started_at` / `queued_at`：**ISO 8601 字符串**（人类可读 debug 用）；`started_at_ms` 是毫秒戳，超时判定由 poll.js 每 tick 调 `dispatch.js sweep` 按它 + `profile.dispatch.max_turn_time_mins`（默认 0 = 不启用）自动做，主会话不自己算
- `state.json.last_processed_time`：**毫秒时间戳**（见 §最高优先级规则 1）——两者格式故意不同，不要混用
