---
name: doctor
description: Health check for cc-bot in current project — version drift, profile validity, runtime state, zombie permissions, statusline shim, lark-cli auth
---

Run a read-only health check of cc-bot for the **current project**. **No file is modified** — fixes are only suggested.

Execute checks in parallel where possible. Collect results, then print one unified markdown report at the end. Each line uses `✓` (pass) / `⚠` (drift / needs attention) / `✗` (broken / missing) / `ℹ` (informational).

---

## Checks

### 1. Version

- **Installed version**: Read `${CLAUDE_PLUGIN_ROOT}/.claude-plugin/plugin.json` → `version`
- **Active scopes**: Read `~/.claude/plugins/installed_plugins.json` → list every `cc-bot@cc-bot` entry（文件里每条只有 `scope` / `version` / `installPath` / `installedAt` / `lastUpdated`，**没有 projectPath**：`project` / `local` 作用域属于哪个项目要看该项目 `.claude/settings.json` 的 `enabledPlugins`）. Mark:
  - `user` scope missing → ✗ not installed globally
  - `project` scope for a **different** project than current → ℹ 与当前项目无关，保留
  - `project` scope for current project but `version` < `user` scope version → ⚠ stale project pin
- **Latest release on GitHub** (best-effort, 3s timeout): `curl -sfL --max-time 3 https://api.github.com/repos/WaterTian/cc-bot/releases/latest | grep '"tag_name"' | head -1`
  - If latest > installed → ⚠ 提示升级：**逐条**执行（CC 的 `/plugin ...` 是交互面板，不支持 shell `&&` 串联）：
    1. `/plugin marketplace update cc-bot`（打开面板并刷新 marketplace，从它装的插件一并更新；看到新版关闭面板）—— 没有 `/plugin update` 斜杠命令，面板里仍是旧版就点 Installed 页的 **Update now**，或终端 `claude plugin update cc-bot@cc-bot` 后重启 CC
    2. `/reload-plugins`
    3. `/cc-bot:start`（v0.1.40+ self-heal 取代手工 setup + doctor）

    或直接重启 CC：若已开 autoUpdate（README §Updating > [!TIP]），`/exit` + shell `claude` 自动拉新版，进会话 `/cc-bot:start` 即可
  - curl 失败 / 无 release → ℹ 跳过

### 2. Profile (`.cc-bot/profiles/active.json`)

- File exists? ✗ if missing → suggest `/cc-bot:setup`
- Field validity（按 `im.type` 分流）:
  - `im.type` in `['lark', 'slack']` — 其他值 → ✗ unsupported adapter
  - **slack**：`im.bot_user_id` 匹配 `^U[A-Z0-9]+$`、`im.chat_id` 匹配 `^C[A-Z0-9]+$`、`im.extra.bot_token` 以 `xoxb-` 开头、`im.extra.app_token` 以 `xapp-` 开头 —— 缺或不匹配 → ✗；再跑 `node ${CLAUDE_PLUGIN_ROOT}/runtime/slack-send.js check` → `ok:false` → ✗「Slack SDK 未装或 Node 找不到：<missing>」+ `hint`。下面带 `oc_` / `cli_` 字样的检查仅 lark
  - `im.bot_app_id` matches `^cli_[a-z0-9]+$` and **not** `cli_xxxxxxxxxxxx` — ✗ if still placeholder
  - `im.chat_id` starts with `oc_` and length > 20 — ✗ if placeholder
  - `im.chat_ids`（v0.1.51+，可选，多群）：若存在须是数组、每项非空字符串且格式同 `im.chat_id`（lark `oc_` / slack `C`）；类型不对 → ✗；含重复 / 含 `im.chat_id` 本身 → ℹ 运行时已自动去重；非空时报 ℹ「监听 N 个群（主群 `<chat_id>`），polling 每 tick N 次计费调用，NEW_MSG 带 CHAT 标签」。⚠ 若 profile 顶级或 `im` 块里出现 `chat_ids` 以外的多群写法（如 `chat_id` 是数组）→ ✗「多群请用 `im.chat_ids`，`im.chat_id` 必须是单个主群」
  - `project.root` is an existing directory — ✗ if path 不存在 / 仍是 `D:/Path/To/Project`
  - `paths.bot_temp_abs` / `bot_temp_rel` both present — ⚠ if missing
  - `members.admin_open_ids` non-empty array — ⚠ if `[]`（ admin 权限矩阵将全部回退到 member）
- **`intent_permissions`（v0.1.23+，可选）**：若存在，校验每个 value ∈ `{'public','admin','admin-confirm','group-rejected'}` —— ✗ 命中无效值并报告对应 key + 列出有效值集合（运行时对无效值 fail-closed：`permission.js` 按 `admin` 级处理，普通成员会被拒；大小写 / 首尾空白会先归一，`Admin` 等同 `admin`）。同时若 key 不在 `profile.intents` 也不在 `permission.js BUILTIN_LEVELS` 中 → ⚠ "声明了未知 intent `<key>` 的权限"。
- **`privacy.blocklist`（v0.1.24+，可选）**：若 `profile.privacy.blocklist` 存在，校验是数组且每项是非空 string —— ✗ 命中非法值。校验长度 ≥ 2（短真名易误吃），< 2 报 ⚠"<name>" 太短可能误吃常用词。
- **`dispatch.max_turn_time_mins`（v0.1.37+，可选）**：若存在，校验是非负数（默认 `0`=不启用）。`> 0` 且 `< 5` 时报 ⚠「<N> min 偏激进，首次 pnpm i / 大仓 build 可能撞墙；建议 30+」；类型非数字 / 负值 → ✗。
- **Profile 字段 migration（v0.1.28+）**：跑 `node ${CLAUDE_PLUGIN_ROOT}/runtime/profile-migrate.js check --project <root>`，若返回 `count > 0` → ⚠ 报「profile 缺 N 个新版字段：[paths...]，建议 /cc-bot:setup 自动 backfill」。本工具不修，doctor 是只读诊断；修法由 setup 跑 apply。
- **Schema drift（v0.1.21+，issue #11）**：扫 profile **顶级**键，对每个属于 IM 域且应在 `im.*` 下的已知字段名报 ⚠。已知名单：`busy_placeholder` / `busy_reaction` / `debug` / `locale` / `type` / `bot_app_id` / `bot_open_id` / `chat_id` / `chat_ids` / `chat_name` / `bot_user_id` / `extra` / `streaming_card` / `transport`。命中即报：
  - ⚠ 「字段 `<name>` 写在 profile 顶级 — poll.js 只读 `im.<name>`，当前值不会生效。请把它搬到 `im` 块内」
  - 背景：v0.1.19 引入 `im.busy_placeholder` opt-out 时已纳 `im` 块，若用户曾按非官方示例写在顶级，开关将静默失效

### 3. Runtime (`.cc-bot/runtime/`)

- `state.json` exists? ✗ if missing → `/cc-bot:setup` 或手工创建
- Read `state.json.monitor_task_id`:
  - null / empty → ℹ bot 当前未启动
  - 非空 → `TaskGet(id)` → status `running` ✓ / `failed` / `completed` ⚠ 提示跑 `/cc-bot:start` 或见 SKILL §Monitor 异常重启（步骤在 `skills/lark-bot/references/troubleshooting.md`）
- `poll.pid` exists?
  - 不存在 → ✓（未在跑，正常态）
  - 存在 → 读出 pid，用 `tasklist //FI "pid eq <pid>"` (Windows) 或 `ps -p <pid>` (unix) 验证
    - 进程活 + state.monitor_task_id 非空 → ✓
    - 进程死 → ⚠ 陈旧 pid 文件，建议 `rm .cc-bot/runtime/poll.pid`
- `last-startup-error.json` exists?（v0.1.13+，acquireLock 失败时 poll.js 落盘）
  - 不存在 → ✓（上次启动未遇撞锁）
  - 存在 → 读出 `iso` / `reason` / `blocked_by_pid` / `message`：
    - ⚠ 报告「上次 `/cc-bot:start` 启动失败」+ 失败时间（`iso`）+ 原因（`reason`）+ 被占 pid（`blocked_by_pid`）
    - 进一步用 `tasklist //FI "pid eq <blocked_by_pid>"` (Windows) / `ps -p <blocked_by_pid>` (unix) 查该 pid 是否仍活：
      - 已死 → ⚠ 占锁进程已退，残留陈旧 `poll.pid`；建议 `rm .cc-bot/runtime/poll.pid` 后重跑 `/cc-bot:start`
      - 仍活 → ⚠ 确有另一实例（或还没到 EPIPE 连续 3 tick 自杀点的孤儿，默认 ≈3min）；按 `message` 字段指引处理
    - 注：成功 `/cc-bot:start` 后此文件由 poll.js acquireLock 自动清除；文件仍在 = 之后没有成功启动过
- `state.last_processed_time`：若是数字且距今 > 24h 且 `paused=false` → ⚠ 提示 bot 可能长期未收到消息
- `poll.busy-held`（v0.1.20+，issue #9）：
  - 不存在 / 空对象 → ✓
  - 存在 → 读出 entries 数量 + 最老条目年龄：
    - 全部 < 10min → ℹ N 条 held 消息中（属正常 busy 窗口残留，下一 tick 会 emit）
    - 任一 > 10min → ⚠ 陈旧 held 条目（poll.js 10min TTL 应自动清，若仍在说明 prune 没跑过；如确认无活 poll.js，建议 `rm .cc-bot/runtime/poll.busy-held`）
- **原子写残留 `.tmp-*`（v0.1.36+）**：扫 `.cc-bot/runtime/` 下 `.tmp-` 前缀文件：
  - 不存在 → ✓
  - 存在 → ⚠ 「上次 atomic write 中断残留 N 个：[<前 3 个文件名>...]，多数情况是 crash/断电的副产物，可直接 `rm .cc-bot/runtime/.tmp-*` 清理」。残留 = 进程在 rename 之前被强杀的信号，目标文件本身未被污染（仍是上次成功写入的版本），无数据丢失
- **`agents.json` schema（v0.1.37+）**：读 `agents.json` →
  - `version` 字段缺失 / 非数字 → ⚠ 「agents.json 缺 version 字段（v0.1.37+ CAS 用），下次 register/complete/sweep 写入时会自动补 1，无副作用」
  - `running[]` 任一条目缺 `started_at_ms` 且 profile `dispatch.max_turn_time_mins > 0` → ⚠ 「running 任务 `<id>` 缺 started_at_ms，本任务永不被 sweep 回收（v0.1.37 之前的旧条目）；待该 worker 自然 complete 后即恢复正常」
  - **超龄 running 警告**：profile `dispatch.max_turn_time_mins > 0` 时，扫 `running[]` 找 `now - started_at_ms > max_turn_time_mins * 60 * 1000` 的项 → ⚠ 「running 任务 `<id>` 已超时 `<X> min`（超过 max=<N>），下个 poll.js tick 会 sweep；若 bot 未跑（poll.pid 不存在）→ 任务永远卡 running 占 slot」

### 3.5. polling_mode 漂移（v0.1.20+，issue #8）

读 `process.env.ANTHROPIC_BASE_URL`（doctor 主会话同一进程的 env 即可），与 `profile.polling_mode` 比对：
- env 含 `api.anthropic.com` 或未设 → `expected_mode = monitor`
- 否则 → `expected_mode = self-poll`

- `expected_mode === profile.polling_mode` → ✓
- 不一致 → ⚠ 「profile = <profile.polling_mode>，env 探测建议 <expected_mode>。bot 会用 profile 的回路（self-poll 平均 1.5min 延迟 vs Monitor 即时 push），可能与端点不匹配。要切：编辑 .cc-bot/profiles/active.json 的 polling_mode → "<expected_mode>"，再 /cc-bot:stop + /cc-bot:start」

### 3.6. 跨项目 poll.js 实例 + 配额成本（v0.1.46+，issue #23）

飞书基础版配额是**租户级共享 1M 调用/月**，跨所有自建应用。polling 计费、事件订阅不计费；孤儿 poll.js（项目结束后忘了 stop）会 24h 不停烧配额，且撞满后**整租户所有 app** 都返 `99991403` / 429。本检查把「全机在跑的 poll.js」摊开可见（PID 单例锁只防同项目重复，跨项目孤儿它管不到）。

- **枚举全机 poll.js**：
  - **macOS / Linux**：`ps -axo pid,command | grep -E 'runtime/poll\.js .*--project' | grep -v grep`（不用 `pgrep -fl`：Linux procps 只打进程名，取不到 `--project`）
  - **Windows**（Git Bash）：`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='node.exe'\" | Select-Object ProcessId,CommandLine" | grep -i 'runtime[/\\]poll.js'`（`wmic` 在 Win11 24H2+ 已移除）
- 对每条提取 `--project <path>`：
  - path === 当前项目 → ✓ 本项目实例（正常）
  - path !== 当前项目 → ℹ 「另一项目 `<path>` 的 poll.js 在跑（pid <N>）」+ 进一步判该 path 是否仍存在：目录已删 / profile 缺失 → ⚠ 「疑似**孤儿**：项目 `<path>` 已不存在但 poll.js 仍在烧配额，建议 `kill <pid>` + 清其 `poll.pid`」
- **传输模式行（lark，v0.1.49+）**：读 `profile.im.transport`：
  - `push` → ℹ 「lark push：事件长连接（不计配额）+ 校对轮询 @ `<push_reconcile_interval_ms/1000>`s ≈ `<86400000/interval>` calls/day」；再跑 `LARK_CLI_NO_PROXY=1 lark-cli event status --json` 看本机事件总线：`running=true` → ✓ 事件流在线；`not_running` 且本项目 poll.js 在跑 → ⚠ 「事件流未建立，poll.js 可能已回落 polling —— 看 `events.log` 最近的 `push-fallback-polling` 行取原因（常见：另一台机器占着该 app 的事件总线 / lark-cli 缺 scope）」
  - 其它值 → 走下面配额成本行（polling）
- **配额成本行（本项目，仅 lark polling）**：读 `profile.polling_interval_ms`（缺省 60000，v0.1.46+）+ `im.type`，算空转投影：
  - `ticksPerDay = round(86400000 / interval_ms) × 群数`（`im.chat_ids` 多群时每群 1 次；记忆化后空转 1 计费/tick/群）；`calls/day ≈ ticksPerDay`；`calls/month ≈ ticksPerDay × 30`
  - ℹ 「本项目 lark polling @ `<interval_s>`s：空转≈`<calls/day>`/day ≈`<k/month>`k/month（活跃遇新消息 tick +1 raw 调用）」
  - 若 `interval_ms < 30000` → ⚠ 「间隔 `<X>`s 偏高频（默认 60s），配额成本按比例上升；多 bot / 多 app 共租户时务必调大 `polling_interval_ms`」
  - slack（push）→ ℹ 「push 模式事件驱动，空闲零轮询调用」
- **多实例合计提示**：若枚举出 ≥2 个活 poll.js → ⚠ 「当前 N 个 poll.js 在跑，配额租户级共享，合计空转 ≈ Σ(each calls/day)；确认没有孤儿」

### 3.7. Claude 额度预警（v0.1.47+）

```bash
node ${CLAUDE_PLUGIN_ROOT}/runtime/quota-alert.js status --project <项目根>
```

`status` 是只读的（不写 `quota-notified.json`）。按返回报：

- `ok:true` → ℹ 「5h 额度 `<used>`%（阈值 `<warnAt>`/`<urgentAt>`，`<hhmm>` 重置）」；`level` 非 null 时补当前档位
- `ok:false` → 按 `reason`：`disabled` = ℹ 已关闭；`hud-missing` / `hud-stale` = ⚠ 「HUD 无数据或超 15min 未更新，额度预警静默中」+ 指向 §5 statusline shim 检查；`window-expired` / `no-rate-limits` = ℹ 数据待刷新（跑一次工具调用即可）
- `ok:true` 且 `reason: 'hud-stale-holding'` → ⚠ 「上窗口已耗尽且 HUD 停更，poll.js 仍按 resets_at 在 hold 群消息」+ 重置时刻

### 3.8. 主会话假死告警（v0.1.50+，issue #4）

读 `profile.heartbeat.stall_mins`（缺省 0 = 关闭）：

- `0` → ℹ 「假死告警未启用（heartbeat.stall_mins=0）」+ 一句建议：设 10~15 后，poll.js emit 群消息 N 分钟内主会话无动静会主动发群 + 终端 BOT_WARN
- `>0` 且 `.cc-bot/runtime/hud-stdin.json` 不存在 → ⚠ 「假死告警已开但无 statusline 心跳，判定静默中」+ 指向 §5
- `>0` → ℹ 「假死告警 N min」；再 `grep "stall-suspected\|stall-recovered" .cc-bot/runtime/events.log | tail -3`，有命中则原样列出（时间 + pending/hud 秒数 + msg id），供判断是真卡死还是长任务误报（误报多 → 建议调大 stall_mins）

### 4. Bash 权限集 (settings.local.json)

- Read `<project-root>/.claude/settings.local.json`（不存在跳过）

**4a. 必要 Bash 权限通配完备度（v0.1.38+；v0.1.39+ soft match）** — setup §9 写入的"纯加法"规则集，缺任一项主流程会反复弹权限询问。按当前 IM_TYPE + process.platform 计算期望列表：
- 共通：runtime/*.js 当前平台通配 + 插件缓存 `Read/Edit/Write(//<平台家目录前缀>/*/.claude/plugins/cache/cc-bot/cc-bot/**)` 三条（v0.1.44+，issue #14）+ `Bash(curl -sfL --max-time * https://api.github.com/repos/WaterTian/cc-bot/*)`
- lark 额外：`Bash(lark-cli *)` + `Bash(npm install -g @larksuite/cli*)` + `Bash(npm i -g @larksuite/cli*)`
- slack 额外：`Bash(npm install -g @slack/socket-mode*)` + `Bash(npm install -g @slack/web-api*)` + `Bash(npm i -g @slack/socket-mode*)` + `Bash(npm i -g @slack/web-api*)`

**对每条期望规则三档分类**（避免对已手工授权了等价更窄规则的用户反复啰嗦报缺）：

1. **exact match**：与 actual 字符串完全相等 → ✓
2. **soft covered**：actual 里有功能等价的更细粒度规则。按 **expected 规则的关键词所属家族** 判定：
   - 含 `lark-cli` 字串的 expected → actual 任一规则字符串含 `lark-cli` 即 soft covered（覆盖 `Bash(lark-cli auth *)` / `Bash(LARK_CLI_NO_PROXY=1 lark-cli *)` / `Bash(/path/to/lark-cli --version)` 等所有更窄形式）
   - 含 `curl` 且含 `github` 的 expected → actual 任一规则字符串同时含 `curl` 和 `github` 即 soft covered（覆盖 `Bash(curl -sfL --max-time 3 https://api.github.com/repos/WaterTian/cc-bot/releases/latest)` 等具体路径）
   - 含 `@larksuite/cli` / `@slack/socket-mode` / `@slack/web-api` 的 expected → actual 任一规则字符串含 `npm` 即 soft covered（`Bash(npm i *)` / `Bash(npm install *)` / `Bash(/opt/homebrew/bin/npm i *)` 任何形式都覆盖)
   - 含 `cache/cc-bot/cc-bot/*/runtime/*.js` 的 expected（runtime 通配）→ **不做 soft match**（路径必须精确才有意义，跨平台前缀也要对）
   - 含 `plugins/cache/cc-bot/cc-bot/**` 的 expected（插件缓存 Read/Edit/Write 通配）→ actual 里**同 tool 前缀**（Read( / Edit( / Write( ）且路径字符串含 `cache/cc-bot/cc-bot` 即 soft covered（覆盖用户手工授权的更宽 `Read(//Users/name/.claude/**)` 或更窄 `Read(//Users/name/.claude/plugins/cache/cc-bot/cc-bot/*/runtime/**)` 等形式；三条按 tool 各自独立判定）
3. **hard missing**：以上两档都不沾

**输出规则**：
- 全 exact + soft covered，0 hard missing → `✓ Bash 权限完整（<E> 条 exact + <S> 条 soft-covered by 自定义规则）`
- 仅 soft covered 有但 0 hard missing → 同上 ✓，附 ℹ 提示 "可选重跑 /cc-bot:setup 加官方通配以减少未来 doctor 噪音"
- M 条 hard missing → ⚠ 「缺 M/N 条期望权限（含 runtime 通配类不可省）：[<前 3 条 hard missing>...]，建议重跑 /cc-bot:setup（step 9 幂等补齐）」
- 多于期望（用户自加额外项）→ ℹ 不报警，尊重用户授权

**4b. 僵尸硬编码版本路径** — 扫 `permissions.allow[]` 内含 `cache/cc-bot/cc-bot/<具体数字版本号>/` 硬编码版本号的规则。对每条命中：
- 提取规则里嵌的版本号 vs 当前 cc-bot installed version
- 版本相同 → ℹ 规则匹配当前版本，仍有效（可选择升级为通配以防下次升级再弹）
- 版本不同 → ⚠ 僵尸规则，列出完整 rule 字符串 + 推荐替换为 setup §9 的平台通配（整条 `runtime/*.js`，不是单个 poll.js）：
  ```
  macOS:   Bash(node /Users/*/.claude/plugins/cache/cc-bot/cc-bot/*/runtime/*.js *)
  Linux:   Bash(node /home/*/.claude/plugins/cache/cc-bot/cc-bot/*/runtime/*.js *)
  Windows: Bash(node C:/Users/*/.claude/plugins/cache/cc-bot/cc-bot/*/runtime/*.js *)
  ```

### 5. Statusline shim (`~/.claude/settings.json`)

- Read `~/.claude/settings.json`。不存在 → ⚠ 未注册
- `statusLine.command` 含 `cc-bot` 且含 `statusline.js` → 进一步查路径（`${CLAUDE_PLUGIN_ROOT}` 展开后的绝对路径）：
  - 路径含 `/plugins/cache/cc-bot/cc-bot/<ver>/` 且 `<ver>` = 本地缓存当前版本 → ✓
  - 路径含 cache 但 `<ver>` 过期（不等于当前本地缓存版本）→ ⚠ 路径指向旧缓存版本，升级后未同步；建议重跑 `/cc-bot:setup`（Stage E step 7 会覆盖为当前路径）
  - 路径不在 cache 下（指向 `D:/Projects/cc-bot` 等本地开发仓）→ ⚠ 路径非 cache，若该仓被移动或删除会失效；建议在正式（非 `--plugin-dir`）CC 会话里重跑 `/cc-bot:setup`
- 含 `cc-hud` 不含 cc-bot → ⚠ shim 未经 cc-bot 包装，`hud-stdin.json` 不会落盘
- 其他值 / 缺失 → ⚠ 建议重跑 `/cc-bot:setup`（Stage E step 7 会幂等注册）
- ✓ 时进一步查 `.cc-bot/runtime/hud-stdin.json` 是否存在：
  - 不存在 → ⚠ statusline tick 尚未触发过，随便跑一次 tool 后再查
  - 存在但 JSON 解析失败 → ⚠ 文件损坏

### 5b. Main-busy hook (`~/.claude/settings.json`, v0.1.6+)

同一份 `~/.claude/settings.json`，查 `hooks.UserPromptSubmit` / `hooks.Stop` 两个事件：
- 任一事件下 `.hooks[].command` 含 `main-busy.js lock`（UserPromptSubmit）或 `main-busy.js unlock`（Stop） → 进一步查路径（规则同 §5）：
  - cache 路径且版本号 = 本地缓存当前版本 → ✓
  - cache 路径但版本号过期 → ⚠ 建议重跑 `/cc-bot:setup`（Stage E step 8 会覆盖为当前路径）
  - 非 cache（指向本地开发仓）→ ⚠ 建议在正式（非 `--plugin-dir`）CC 会话里重跑 `/cc-bot:setup`
- 两个事件都缺 → ⚠ 未注册（主窗口对话期间群消息不会让路）→ 建议重跑 `/cc-bot:setup`（Stage E step 8 会幂等注册）
- 只有一个 → ⚠ 半注册，另一侧缺失会导致锁永不解或永不上
- 额外查 `.cc-bot/runtime/main-busy.lock` 存活状态：
  - 不存在 → ℹ 主窗口空闲
  - 存在且 ts 距今 < 10min → ℹ 主窗口忙碌中
  - 存在且 ts 距今 > 10min → ⚠ 锁过期未清理（poll.js 下轮应自动清 + 写 events.log 告警，若仍在 → 检查 poll.js 是否在跑）
- 占位消息开关（v0.1.19+）：读 `profile.im.busy_placeholder`：
  - `true` 或缺失 → ℹ 占位已启用（per-lock 去重 + 5min 全局节流；降级心跳保留）
  - `false` → ℹ 占位已关闭（主会话忙碌时群里不再发占位；卡死场景也不会发降级心跳，需自己监 events.log）

### 5c. Todo-bridge hook (`~/.claude/settings.json`, v0.1.32+)

同一份 `~/.claude/settings.json`，查 `hooks.PreToolUse` 数组中是否有 matcher 含 `TodoWrite|TaskCreate|TaskUpdate` + command 含 `todo-bridge.js`：
- 存在且路径与当前版本对齐 → ✓ 主会话 TodoWrite 自动 mirror 到流式卡片
- 存在但路径过期（指向旧 cache 版本号或本地开发仓）→ ⚠ 建议重跑 `/cc-bot:setup`（step 8.5 会刷新路径）
- 不存在 → ℹ 未注册（worker 派工进度仅靠 worker 自报 `streaming-card.js report`，丢主会话 TodoWrite 这条 mirror 通道）→ 建议重跑 `/cc-bot:setup`（step 8.5 会幂等注册）

### 5d. Permission-bridge hook (`~/.claude/settings.json`, v0.1.49+)

```bash
node ${CLAUDE_PLUGIN_ROOT}/runtime/permission-bridge.js status --project <项目根>
```

→ `{enabled, mode, wait_secs, admins, hook_registered, pending}`，按返回报：
- `enabled=false` → ℹ 「权限桥未开启（主会话权限弹窗不转群）。开法：profile `permission_bridge.enabled=true`，`mode` 选 `notify` / `approve`」
- `enabled=true` 且 `hook_registered=false` → ⚠ 「已开启但 hook 未注册 → 跑 `/cc-bot:start`（§0b 会自愈注册）或重跑 `/cc-bot:setup`」
- `enabled=true` 且 `mode=approve` 且 `admins=0` → ⚠ 「approve 需要 `members.admin_open_ids`，运行时会自动降级 notify」
- `enabled=true` 其余 → ✓ 「权限桥 `<mode>`（等待 `<wait_secs>`s，`<admins>` 位管理员可代答）」
- `pending` 非空 → ℹ 「当前 N 条待确认：#id …」

### 6. lark-cli

- `lark-cli --version` 成功？✗ if not found → `npm i -g @larksuite/cli`
- **版本下限（v0.1.22+ 流式卡片要求）**：parse `lark-cli --version` 输出（形如 `lark-cli version 1.0.53`），semver < `1.0.47` → ⚠「lark-cli `<X.Y.Z>` 老于 1.0.47，cardkit v2 流式卡片不可用；升级 `npm i -g @larksuite/cli@latest`」
- **scope 检查（v0.1.22+ 流式卡片要求）**：`lark-cli auth check --scope "cardkit:card:write cardkit:card:read" --json` →
  - `ok: true` → ✓ scope 齐
  - `ok: false`（missing 含 cardkit:*）→ ⚠「bot token 缺 cardkit scope（升 lark-cli 后没重 login 拿新 scope 的常见症状），跑 `lark-cli auth login --scope "cardkit:card:write cardkit:card:read"`」
- `lark-cli auth list`（默认输出 JSON，不要加 `--format json`）：
  - 空 `[]` → ✗ 未登录，建议 `lark-cli auth login`
  - 非空 → 列出 appId / userName，按每条的 `tokenStatus` 分档：
    - `active` → ✓
    - `needs_refresh` → **ℹ**（不是 ⚠）：access_token 过期但 refresh_token 仍可用，下一次 API 调用会自动续，**不要建议用户 `auth login`**
    - `revoked` / `expired`（指 refresh_token 级）/ `invalid` / 其他异常 → ⚠ 建议 `lark-cli auth login`

### 7. cc-hud (optional)

- `~/.claude/plugins/installed_plugins.json` 含 `cc-hud@` key → ℹ 已装 `<version>`
- 未装 → ℹ 未装（不影响 cc-bot 群 HUD 意图，仅影响状态栏视觉；可选装 `/plugin marketplace add WaterTian/cc-hud` + `/plugin install cc-hud@cc-hud`）

---

## Output format

打印一份汇总 markdown 块：

```
cc-bot doctor — <project.display_name 或 project-root basename>
安装版本 <X.Y.Z> · Claude Code <CC version from hud-stdin 若有> · <当前时间>

## 版本
<✓ / ⚠ / ✗ 行>

## 作用域
<逐条作用域 + 版本>

## Profile
<字段校验结果>

## 运行时
<Monitor / poll.pid / last-startup-error / state.last_processed_time / busy-held / polling_mode 漂移（§3.5）>

## poll.js 实例 / 配额（issue #23）
<跨项目 poll.js 枚举 + 孤儿判定 + 本项目空转 calls/day·month 投影>

## Claude 额度（v0.1.47+）
<5h used% + 阈值 + 重置时刻；HUD 不可用时提示预警静默中>

## 假死告警（v0.1.50+）
<heartbeat.stall_mins 开关 / 无 HUD 心跳提示 / 最近 stall-suspected 记录（§3.8）>

## 权限扫描
<零僵尸则 ✓ "未发现硬编码旧版本路径"；否则列出僵尸条目>

## Statusline
<shim 注册 / hud-stdin 生成状态>

## Hooks
<main-busy（§5b）/ todo-bridge（§5c）/ permission-bridge（§5d）注册状态 + 路径版本>

## lark-cli
<版本 + auth 状态>

## cc-hud（可选）
<已装 / 未装>

---

## 建议动作（按优先级）

1. <最紧迫的 fix，例 "profile im.chat_id 仍是占位符 → 重跑 /cc-bot:setup"> 
2. <次要 fix，例 "settings.local.json 有 0.1.0 僵尸规则 → 替换为通配"> 
3. ...

无建议时写 "✓ 一切正常"。
```

**重要：不要擅自动手改任何文件**。doctor 只报告，由用户决定是否执行建议动作。若用户在 report 后说 "帮我清"/"自动修" 再逐项执行。
