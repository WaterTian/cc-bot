# cc-bot — Claude Code 插件开发者文档

本仓库是 **cc-bot Claude Code 插件** 的源码仓库。cc-bot 本身**不自举跑 bot**，测试/自用在独立项目目录（例 `D:\Projects\cc-bot-test\`）进行，通过 `claude --plugin-dir D:/Projects/cc-bot` 本地加载。

## 仓库结构

```
cc-bot/
├── .claude-plugin/
│   ├── plugin.json              # 插件元数据（name / version / commands / skills）
│   └── marketplace.json         # marketplace 入口注册（`/plugin marketplace add WaterTian/cc-bot` 读此文件）
├── package.json                 # npm 元数据
├── adapters/                    # IM 抽象层
│   ├── base.js                  # IMAdapter 基类（接口定义，含 push 模式 startListening/stopListening）
│   ├── factory.js               # v0.1.49+ createAdapter(profile) 单一入口（poll.js + permission-bridge.js 共用）
│   ├── lark.js                  # 飞书实现（包 lark-cli；默认 polling，v0.1.49+ im.transport='push' 走 `lark-cli event consume` 事件长连接 + 自动重连，不可恢复抛 fatal 让 poll.js 回落）
│   └── slack.js                 # Slack 实现（@slack/socket-mode + @slack/web-api，push 模式 v0.1.12+）
├── runtime/                    # 所有"决策 / 转换 / 状态管理"代码化的 CLI 工具（SKILL.md 调它们看返回 → 不再 prose 推理）
│   ├── poll.js                  # 消息主进程（Monitor 托管）— 必须接 --project <abs>；IM_MODE='polling'(lark) / 'push'(slack)；v0.1.51+ 多群 im.chat_ids（逐群拉取 + poll.cursors.json 每群游标 + NEW_MSG CHAT 标签）
│   ├── slack-send.js            # 跨平台 Slack Web API helper（v0.1.12+ 规避 Win curl GBK 乱码 + token 暴露；v0.1.30+ 自动 redact）
│   ├── atomic-write.js          # v0.1.36+ 原子写 helper — `.tmp-uuid + fsync + rename + cleanup`；runtime/ 全部 JSON 状态文件写点（agents.json / state.json / busy-held / profile / cursors / tripwire 等十余处）统一走，防 crash/断电留半截
│   ├── streaming-card.js        # v0.1.22+ Feishu CardKit v2 流式卡片 driver — worker 调 `report` 统一入口，CLI 内部按 profile + 内容长度自动选 卡片 / 文本 / 降级，自动 redact 自动脱敏；v0.1.36+ state.lastContentHash sha1 dedup 跳过同 content 重复 PUT（todo-bridge 高频同 diff 不再刷屏 + 省 CardKit quota）
│   ├── streaming-card-policy.js # v0.1.35+ 单一事实源 — `canUseStreamingCard(profile)` 被 streaming-card / dispatch / todo-bridge 共用，去除 3 处 inline `im.type+enabled` 判断漂移
│   ├── permission.js            # v0.1.23+ 角色 + intent level 判定（admin_open_ids 白名单 + intent_permissions 表 + 高危名字防御），SKILL §角色与权限 代码化
│   ├── confirm.js               # 待确认状态机 — admin-confirm 级意图「先挂起、等发起人本人确认」：request 写 / resolve 判（只认发起人 + 明确确认词 + 晚于确认提示的消息，15min 过期，确认时复核权限，先清空再放行）；state.json.pending_confirm 只经它读写，SKILL §待确认 代码化
│   ├── intent.js                # v0.1.23+ intent 解析 — 占位符替换（<project.root> 等）+ 动态可用清单 + doc_progress 文件存在校验
│   ├── redact.js                # v0.1.24+ 文本脱敏 — slack token / Bearer / JWT / app_secret / 飞书 cli_/ou_/om_/oc_/on_ ID / 邮箱 / 手机号 / profile.privacy.blocklist 真名；lark + slack 发群入口自动调
│   ├── ack-detect.js            # v0.1.24+ 短消息 ACK 语义判定（yes/continue/ok/thanks + 停止词否决）+ 建议回复
│   ├── bot-switch-detect.js     # issue #18 群消息开关词表检测 + tripwire 闸门 — poll.js 标 envelope FLAGS，start/stop.md pre-flight 读 tripwire 拒执行（三层防御之一）
│   ├── quota-alert.js           # v0.1.47+ Claude 5h 额度预警 — poll.js 每 tick 读 hud-stdin.json 的 rate_limits.five_hour，跨 85/95/耗尽 三档发群（resets_at 当窗口键去重，窗口滚动自动清零 + 补发「已恢复」）；耗尽期走 busy-held hold 群消息，恢复后补推。判定放 poll.js 是因为它是独立进程不吃额度，耗尽时唯一还能开口
│   ├── stall-alert.js           # v0.1.50+ 主会话假死告警（issue #4）— poll.js emit 后 heartbeat.stall_mins 内 HUD 心跳 / agents.json / 群内 bot 发言 三路本地信号都没动 → 发群「似乎卡住了」+ 终端 BOT_WARN + events.log，恢复补「已恢复」；默认 stall_mins=0 关；mainBusy 期间不判；零额外 API；发失败不记账下 tick 重发
│   ├── dispatch.js              # v0.1.25+ agents.json 调度生命周期（evaluate / register / complete / ls）— tags 冲突 + slot + 同 user 串行全代码化；v0.1.33+ register 同步预热流式卡片（首帧 6-10s → 1-2s, issue #15）+ complete 兜底 finalize 孤儿"● 处理中"卡；v0.1.35+ register 响应加 `preheated:bool`，SKILL.md 据此一行判要不要回群占位（不再 LLM 推 lark+flag）；v0.1.37+ `sweep` 子命令 + agents.json `version` CAS — poll.js 每 tick 按 `profile.dispatch.max_turn_time_mins`（默认 0=不启用）扫超时 running，finalize 卡片为「任务超时」+ 释放 slot；不杀 worker 进程
│   ├── profile-migrate.js       # v0.1.29+ 版本化 profile schema migration — setup 跑 apply backfill 历史新增字段，doctor 跑 check 列 missing
│   ├── todo-bridge.js           # v0.1.32+ CC PreToolUse hook bridge — 主会话 TodoWrite/TaskCreate/TaskUpdate 触发时自动 diff todos → spawn streaming-card.js 把进度推到当前 running 任务的卡片（worker 端零负担，hook 异步 detached 不阻塞主会话）
│   ├── permission-bridge.js     # v0.1.49+ CC PermissionRequest hook — 主会话权限弹窗转群：notify 单向提示 / approve 管理员回「允许 <id>」代答（issue #10 / #17）；默认关，fail-closed，只认 admin_open_ids，远端只能本次允许，回复 id 写 poll.emitted 防被当新任务
│   ├── statusline.js            # CC statusLine shim — 把 HUD stdin 落盘到 .cc-bot/runtime/hud-stdin.json
│   ├── main-busy.js             # CC UserPromptSubmit/Stop hook — 写/删 .cc-bot/runtime/main-busy.lock（v0.1.6+）
│   └── check-image-size.js      # 图片维度门禁（v0.1.11+ 防 Claude API 2000px dimension_limit 阻塞）
├── skills/
│   └── lark-bot/
│       ├── SKILL.md             # bot 行为规范（命名遗留，实际服务 lark + slack 两端）；只留主会话运行时要用的规则
│       └── references/          # 按需 Read 的参考（architecture / main-busy / runtime-files / troubleshooting），SKILL.md 顶部有索引
├── agents/                      # 插件自带 subagent（agents/ 目录自动发现，注册为 cc-bot:<name>）
│   └── worker.md                # cc-bot:worker — 消息调度派单的群任务执行 agent（v0.1.13+，固化发群/回报/脱敏/local-first/证据驱动）
├── commands/                    # slash 命令（由 plugin.json 注册）
│   ├── setup.md                 # /cc-bot:setup（v0.1.12+ Stage 0 选 IM 后按 lark / slack 分流）
│   ├── start.md / stop.md       # /cc-bot:start / /cc-bot:stop（按 im.type 选发送方式 + locale 双语模板）；v0.1.40+ start.md §0 Pre-flight self-heal：profile-migrate apply + Bash 权限补齐，让升级"2 步流程"成立（/cc-bot:setup + /cc-bot:doctor 中间步可省）
│   ├── poll-once.md             # /cc-bot:poll-once — self-poll 单轮（poll.js --once，由 /loop 驱动；仅 polling_mode=self-poll 用）
│   ├── new-profile.md           # /cc-bot:new-profile <name>
│   ├── switch.md                # /cc-bot:switch <name>
│   └── doctor.md                # /cc-bot:doctor（v0.1.2+ 健康检查）
├── templates/
│   ├── template.json            # profile 模板，setup 时 copy 到目标项目 .cc-bot/profiles/（含 im.locale + _slack_example）
│   └── slack-manifest.yaml      # Slack App manifest 模板（v0.1.12+，10 bot scopes + Socket Mode + 3 event_subscriptions）
├── .claude/
│   ├── settings.json            # 开发本仓库用的 permission / MCP 开关（进库）
│   └── settings.local.json      # 本机覆盖，含绝对路径（gitignore）
├── test/                        # node:test 回归测试（redact / permission / bot-switch-detect / confirm），`npm test` 跑；不进 npm 包
├── scripts/
│   ├── release.js               # 一键发版（bump 版本 / CHANGELOG / commit / tag / push / gh release / --npm）
│   ├── pre-commit-scan.sh       # 提交隐私扫描（真实飞书 ID / 黑名单真名 / secret）；core.hooksPath=scripts/hooks 启用
│   └── blocklist.txt.example    # 本地真名黑名单模板（复制为 blocklist.txt，gitignore）
├── assets/logo.png              # README 顶图
├── CHANGELOG.md                 # release.js 维护
├── LICENSE                      # MIT
├── CLAUDE.md                    # 本文件
└── README.md                    # 对外分发文档
```

## 架构要点

- **IMAdapter 抽象**：`adapters/base.js` 定义接口（`listRecentMessages` / `sendText` / `sendImage` / `downloadResource` / `getUser` / `addReaction`，以及 push 模式扩展的 `startListening` / `stopListening`）。已有实现：`adapters/lark.js`（polling）+ `adapters/slack.js`（push，v0.1.12+）。扩展新 IM 时新增 adapter 文件 + `adapters/factory.js` 的分支 + profile `im.type` 即可（poll.js 与 permission-bridge 都经 factory 实例化）。
- **两种工作模式**：`IM_MODE = 'polling'`（lark 默认：HTTP 60s tick 拉 `listRecentMessages`，mainBusy 时不 emit 等下 tick 重 fetch）/ `'push'`（slack：Socket Mode WebSocket 推送；lark v0.1.49+ `im.transport='push'` opt-in：`lark-cli event consume` 事件长连接，不计飞书配额，外加 `push_reconcile_interval_ms` 5min 校对轮询兜底静默断流，长连接不可用自动回落 polling）。push 模式 mainBusy 时**仍必须 emit**，错过永久丢失，与 polling 是根本不同原则。⚠ 一个 bot app 全局只能一条事件总线，多机共用同一 app 时只能一台开 push。
- **IM 无关定位**：cc-bot 是 IM 无关的 Claude Code 群 bot 插件，目前已实现 lark + slack。
- **i18n**：`profile.im.locale` 缺省按 IM 类型决（lark=zh-CN / slack=en-US），覆盖 BUSY 占位 / 上下线通知 / HUD 行。
- **每项目独立 `.cc-bot/`**：使用 cc-bot 的项目在自己根目录下建 `.cc-bot/profiles/` + `.cc-bot/runtime/`，profile 和运行时状态都跟项目走，多项目互不污染。一项目一 IM；一项目可多群（v0.1.51+ `im.chat_ids`，issue #24）：poll.js 逐群拉取、每群独立游标 `poll.cursors.json`（全局游标跨群会丢交叉到达的早消息）、NEW_MSG 末尾带 `CHAT=<群>` 主会话按它回群与 fetch，占位 / 假死告警发触发群、额度预警广播、上下线通知逐群；权限桥只走主群 `im.chat_id`。
- **poll.js 无项目假设**：启动参数 `--project <abs-path>`，所有路径基于此。`${CLAUDE_PLUGIN_ROOT}` 由 Claude Code 在插件安装后注入。
- **三层防御**（详见 SKILL §poll.js 三层防御）：PID lockfile / stdout EPIPE / state 未来值自愈。2026-04-20 polling 架构三坑对策，不可删。v0.1.11 试过补第四层（父进程死亡自杀 ppid 重读），cc-bot-test Win 实测发现 bash 中间层导致检测失效已撤回，跨平台反向追溯 CC PID 方案移 v0.1.13+ 候选。

## 本地开发 / 测试流程

1. **建测试项目**：`mkdir D:\Projects\cc-bot-test`
2. **加载插件**：在测试项目下启 `claude --plugin-dir D:/Projects/cc-bot`
3. **初始化**：在测试项目 Claude Code 会话里发 `/cc-bot:setup` → 生成 `.cc-bot/` 骨架 + 拷贝 template
4. **配置 profile**：编辑测试项目的 `.cc-bot/profiles/active.json`（填测试群 `im.bot_app_id` / `chat_id`）
5. **开启 bot**：`/cc-bot:start`，验证 Monitor 正常启动 + 群消息能收到 NEW_MSG
6. **关闭 bot**：`/cc-bot:stop`
7. **迭代**：修 cc-bot 源码后在测试项目会话里 `/reload-plugins` 热加载

`${CLAUDE_PLUGIN_ROOT}` 在 `--plugin-dir` 下解析为 `D:/Projects/cc-bot`，与发布后从 marketplace 装的路径差异**仅在缓存位置**，业务行为一致。

## 常用指令（在使用 cc-bot 的目标项目里）

| 指令 | 效果 |
|------|------|
| `/cc-bot:setup` | 在当前项目建 `.cc-bot/` 骨架 + 拷贝 template |
| `/cc-bot:start` 或 `开bot` / `开启bot` / `打开bot` | 启 Monitor、发上线通知 |
| `/cc-bot:stop` 或 `关bot` / `关闭bot` / `停bot` | 停 Monitor、发下线通知 |
| `/cc-bot:new-profile <name>` | 从 template 生成新 profile |
| `/cc-bot:switch <name>` | 切换激活 profile |
| `/cc-bot:doctor` | 只读健康检查（版本漂移 / profile / 运行时 / 僵尸权限 / shim / lark-cli auth） |

## 关键约束

- **核心诉求：稳定 > 自愈速度 > 功能丰富**。改动默认选保守方案，自愈动作需可回滚
- **禁止跨项目杀 lark-cli / node 全局进程**。清 poll.js 孤儿时必须按 `--project <root>` 精确匹配
- **工具本身**的代码（SKILL.md / poll.js / adapter / commands / templates）改动不发群
- profile 切换不发群通知（工程改动）
- 真名脱敏：发群文本统一过 `runtime/redact.js`（profile `privacy.blocklist`）；进库内容过 `scripts/pre-commit-scan.sh`（`scripts/blocklist.txt`），见下节
- admin 永久授权：`members.admin_open_ids` 白名单单一事实源，见 SKILL §角色与权限

## Git 提交隐私防护（开发本仓库必装）

仓库带了 pre-commit 扫描脚本，阻止真实飞书 ID / 黑名单真名 / secret 误入 commit。新 clone 后一次性装：

```bash
# 1. 启用 hook 路径
git config core.hooksPath scripts/hooks

# 2. 复制脚本到 hooks 目录（Windows 无 symlink 用复制，Linux/macOS 可 ln -sf）
mkdir -p scripts/hooks
cp scripts/pre-commit-scan.sh scripts/hooks/pre-commit
chmod +x scripts/hooks/pre-commit scripts/pre-commit-scan.sh

# 3. 建本地真名黑名单（gitignore，不进库）
cp scripts/blocklist.txt.example scripts/blocklist.txt
# 编辑 scripts/blocklist.txt 一行一个真名
```

扫描规则：飞书真实 ID (`cli_/ou_/oc_/om_/on_` + 14 位以上字母数字，要求左边界 + 尾段含数字以压误报，全 x 占位放行，与 runtime/redact.js 对齐) + blocklist 子串 + `app_secret/api_key/bearer token` 正则。命中即 `exit 1`。确需绕过用 `git commit --no-verify`（谨慎）。

## 发版流程（维护者）

一键 bump 脚本 `scripts/release.js`：原子更新版本号、prepend CHANGELOG.md、commit、tag、（可选）push、（可选）建 GitHub Release。

**版本号同步**：`release.js` 自动更新 `plugin.json`（`version` + `description` 末尾 `· vX.Y.Z` 标记）/ `marketplace.json`（`metadata.version`）/ `package.json`（`version`）/ `CHANGELOG.md` / git tag。新增带版本号的展示位必须同步加进 `release.js` 的 bump 逻辑 —— 禁止留手动改的版本号。

```bash
node scripts/release.js patch              # 0.1.1 → 0.1.2（默认不推，手工 git push）
node scripts/release.js patch --push       # 写文件 + commit + tag + push main + push tag
node scripts/release.js patch --release    # 一把梭：上面全部 + 自动 gh release create（推荐）
node scripts/release.js patch --release --npm  # 再加 npm publish（包名 cc-bot，账号 watertian；需本机已 npm login）
node scripts/release.js minor --dry        # 预览，不写文件（看 changelog entry 合理再执行）
node scripts/release.js 0.2.0              # 指定具体版本号
```

**`--release` 隐含 `--push`**，需要 `gh` CLI 已装并登录。仅 push tag 不会自动出现在 GitHub releases 页面（v0.1.10 撞过此坑），用 `--release` 一把梭最稳。

**一定要用 `node scripts/release.js` 直接调**，不要走 `npm run release`。原因：`npm run release patch --dry` 里 `--dry` 会被 npm 吞掉不传给脚本，导致本来想 dry 预览的误跑成真实 release。若坚持走 npm，用 `npm run release -- patch --dry`（`--` 分隔符原样转发）。

preflight 校验：必须在 main 分支、工作区干净、目标 tag 不存在。

发版顺序：① 业务/功能性 commit 先做完、全部推上 main → ② `node scripts/release.js <bump> --release --npm` 一把梭（含 npm publish；没登录 npm 就去掉 `--npm`，事后手工 `npm publish`）→ ③ 使用 cc-bot 的项目按 README §Updating 逐条跑升级命令（stop → `/plugin marketplace update cc-bot`（面板里连带更新插件；没有 `/plugin update` 斜杠命令）→ reload-plugins → start）拉新版。

**npm**：包名 `cc-bot`（无 scope），账号 watertian，2026-10-19 起随版本发布；`package.json.files` 白名单限定内容（runtime / adapters / commands / skills / agents / templates / assets / .claude-plugin / README / CHANGELOG / LICENSE），发前 `npm pack --dry-run` 可核对。插件安装仍走 marketplace，npm 只是镜像 + 占名，不提供 `npm i -g` 式安装。

## 先决条件（使用 cc-bot 的项目需要）

- Claude Code 已安装
- **For lark**：`lark-cli` 已全局安装并完成 `auth login`（bot + user 身份）
- **For slack**（v0.1.12+）：`npm i -g @slack/socket-mode @slack/web-api` 全局装（v0.1.52+ adapter 会自动到 npm 全局目录 / NODE_PATH 找；也可在插件目录 `npm install` 这两个包）；`node runtime/slack-send.js check` 验证；按 `templates/slack-manifest.yaml` 在 api.slack.com/apps 建 App + 拿 `xoxb-` Bot Token + `xapp-` App-Level Token（scope `connections:write`）
- Shell：**Windows** 用 Git Bash（adapter 底层借 bash shell 传 argv；不能用 PowerShell/cmd）；**macOS/Linux** 系统自带 bash 即可（无须额外配置）
- 按 profile.intents 需要，安装对应 MCP（如 wechat-devtools / chrome-devtools 等，视项目定）

## effort 调度

主会话调度群消息（收发/意图/派单），短延迟敏感；重活由 worker（`effort: xhigh`）扛。建议项目 `.claude/settings.local.json` 设 `"effortLevel": "low"`。**不要用 env `CLAUDE_CODE_EFFORT_LEVEL`** — 全局生效，可能盖过 worker frontmatter。

## 关于 memory

Claude Code 的 memory 是各开发机本地的，不随仓库走。规则以本文件和 SKILL.md 为准，文档里不要写「见 memory xxx」式引用。
