**排障参考** —— Monitor 异常重启的 5 步流程。Monitor task 挂掉、长时间没有 NEW_MSG、或 `/cc-bot:doctor` 报 Monitor 状态异常时读。

> 以下各节从 SKILL.md 原样移入，未改写；文中的 § 引用都指 SKILL.md 的章节。

### Monitor 异常重启

Monitor persistent task 意外退出（群消息长时间无 NEW_MSG 推送、用户问"群里有消息吗"时发现 bot 不响应），按以下步骤重开：

1. **取 task_id**：先 Read `.cc-bot/runtime/state.json.monitor_task_id`；有值 → 直接 `TaskGet(task_id)`；无值 / 值已失效 → `TaskList` 找描述含 `poll.js` 的 persistent task 作为兜底
2. **按状态分支**：
   - `failed` / `completed` → 走下一步重启
   - `running` 但 poll.js 内部卡死 → `TaskStop(task_id)` 再走下一步
   - `running` 正常 + tick 刚发过消息 → Monitor 没问题，按顺序排查：① `lark-cli auth list` 看 token 是否过期；② Read `profile.active.json` 看 `im.chat_id` / `im.bot_app_id` 字段是否被误改
3. **重新启动**（命令与 `/cc-bot:start` 完全一致）：
   ```
   Monitor(
     command: node ${CLAUDE_PLUGIN_ROOT}/runtime/poll.js --project <profile.project.root>,
     description: cc-bot poll.js（飞书群轮询）,
     persistent: true,
     timeout_ms: 3600000
   )
   ```
4. **回写 task_id**：Monitor 返回新 task_id → Edit `state.json.monitor_task_id`
5. **验证**：下一个 tick 周期（默认 60s）观察 stdout 是否有 `NEW_MSG` / `BOT_INFO` / `BOT_ERROR`；仍无输出则 `/cc-bot:stop` + 人工排查 lark-cli auth 或 profile 字段

**不要做的事**：不要 `kill` 所有 node 进程（会跨项目误杀）；不要删 `.cc-bot/runtime/poll.emitted`（会导致历史消息被当新消息重推）。
