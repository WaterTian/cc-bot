// runtime/confirm.js — 待确认（pending_confirm）状态机
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const confirm = require('../runtime/confirm.js')
const CLI = path.join(__dirname, '..', 'runtime', 'confirm.js')

// ID 运行时拼，避免真实形态的字面量进库
const ADMIN = 'ou_' + 'a1b2c3d4'.repeat(3)
const ADMIN2 = 'ou_' + 'e5f6a7b8'.repeat(3)
const MEMBER = 'ou_' + '0f0f0f0f'.repeat(3)
const CHAT_A = 'oc_' + 'aaaa1111'.repeat(3)
const CHAT_B = 'oc_' + 'bbbb2222'.repeat(3)
const TRIGGER = 'om_' + 'trigger0001'.padEnd(24, '0')
const T0 = 1765000000000 // 触发消息时间
const NOW = T0 + 5000 // 确认提示发出时间
const LATER = NOW + 60000 // 提示之后的一条消息

function mkProject(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccbot-confirm-'))
  const profile = {
    im: { type: 'lark' },
    members: { admin_open_ids: [ADMIN, ADMIN2] },
    intents: { drop_db: '清库', deploy: '部署', wipe: '抹盘' },
    intent_permissions: { drop_db: 'admin-confirm', wipe: 'admin-confirm', deploy: 'admin' },
    ...overrides,
  }
  fs.mkdirSync(path.join(root, '.cc-bot/profiles'), { recursive: true })
  fs.mkdirSync(path.join(root, '.cc-bot/runtime'), { recursive: true })
  fs.writeFileSync(path.join(root, '.cc-bot/profiles/active.json'), JSON.stringify(profile))
  fs.writeFileSync(path.join(root, '.cc-bot/runtime/state.json'), JSON.stringify({ last_processed_time: String(T0), pending_confirm: null, paused: false, monitor_task_id: 'task-1' }))
  return { root, profile }
}
const state = (root) => JSON.parse(fs.readFileSync(path.join(root, '.cc-bot/runtime/state.json'), 'utf8'))
const req = (p, extra = {}) => confirm.request({ projectRoot: p.root, profile: p.profile, sender: ADMIN, intent: 'drop_db', msgId: TRIGGER, msgTime: T0, summary: '清空测试库', now: NOW, ...extra })
const res = (p, extra = {}) => confirm.resolve({ projectRoot: p.root, profile: p.profile, sender: ADMIN, text: 'Y', msgId: 'om_reply', msgTime: LATER, now: LATER, ...extra })
const withProject = (fn, overrides) => { const p = mkProject(overrides); try { return fn(p) } finally { fs.rmSync(p.root, { recursive: true, force: true }) } }

test('request: only writes when permission.js says confirm-needed', () => withProject((p) => {
  // member、以及 admin 级（非 admin-confirm）意图都不该产生待确认
  assert.equal(req(p, { sender: MEMBER }).action, 'refused')
  assert.equal(req(p, { intent: 'deploy' }).action, 'refused')
  assert.equal(req(p, { sender: ADMIN.slice(0, -1) }).action, 'refused')
  assert.equal(state(p.root).pending_confirm, null)

  const r = req(p)
  assert.equal(r.action, 'requested')
  assert.match(r.reply, /清空测试库/)
  assert.equal(r.replaced, null)
  const st = state(p.root)
  assert.deepEqual(st.pending_confirm, { intent: 'drop_db', msg_id: TRIGGER, sender: ADMIN, chat: '', summary: '清空测试库', trigger_ms: T0, requested_at: NOW, expires_at: NOW + confirm.TTL_MS })
  // 其它字段原样保留
  assert.deepEqual([st.last_processed_time, st.paused, st.monitor_task_id], [String(T0), false, 'task-1'])
}))

test('request: a new one replaces the old one and says so', () => withProject((p) => {
  req(p)
  const r = req(p, { sender: ADMIN2, intent: 'wipe', msgId: 'om_second', summary: '抹盘' })
  assert.equal(r.action, 'requested')
  assert.equal(r.replaced.intent, 'drop_db')
  assert.match(r.reply, /抹盘/)
  assert.match(r.reply, /清空测试库/)
  assert.equal(state(p.root).pending_confirm.sender, ADMIN2)
}))

test('request: missing fields throw, nothing is written', () => withProject((p) => {
  for (const bad of [{ sender: '' }, { intent: '' }, { msgId: '' }, { msgTime: undefined }, { msgTime: 'abc' }, { msgTime: 0 }]) {
    assert.throws(() => req(p, bad), JSON.stringify(bad))
  }
  assert.equal(state(p.root).pending_confirm, null)
}))

test('resolve: no pending → none, message continues normally', () => withProject((p) => {
  assert.deepEqual(res(p), { action: 'none', continue: true, reply: null, note: null, pending: null })
}))

test('resolve: requester + confirm word after the prompt → execute exactly once', () => withProject((p) => {
  req(p)
  const r = res(p)
  assert.equal(r.action, 'execute')
  assert.equal(r.continue, false)
  assert.deepEqual([r.pending.intent, r.pending.msg_id, r.pending.sender], ['drop_db', TRIGGER, ADMIN])
  assert.equal(state(p.root).pending_confirm, null)
  // 同一条确认被重复推送：已清空，不会二次执行
  assert.equal(res(p).action, 'none')
}))

test('resolve: confirm / cancel word forms', () => withProject((p) => {
  for (const text of ['Y', 'y', '是', '确认', 'yes', 'Confirm', ' 确认。', '@_user_1 确认', '确认 @bot', '<@U0BOT> Y', 'Y！']) {
    req(p)
    assert.equal(res(p, { text }).action, 'execute', text)
  }
  for (const text of ['N', 'n', '否', '取消', 'no', 'cancel', '@bot 取消。']) {
    req(p)
    const r = res(p, { text })
    assert.deepEqual([r.action, r.continue, state(p.root).pending_confirm], ['cancel', false, null], text)
    assert.match(r.reply, /清空测试库/)
  }
}))

test('resolve: ACK words from the requester neither confirm nor cancel', () => withProject((p) => {
  req(p)
  for (const text of ['好的', 'ok', '嗯', '好', '收到', 'OK']) {
    const r = res(p, { text })
    assert.deepEqual([r.action, r.continue], ['ask-explicit', false], text)
    assert.ok(r.reply)
    assert.equal(state(p.root).pending_confirm.intent, 'drop_db')
  }
}))

test('resolve: requester sends something else → cancelled, message still processed', () => withProject((p) => {
  for (const text of ['会影响哪些表？', '先看下日志', '确认一下影响范围', 'Y 吗', '是不是要先备份']) {
    req(p)
    const r = res(p, { text })
    assert.deepEqual([r.action, r.continue, r.reply], ['cancel-and-continue', true, null], text)
    assert.match(r.note, /清空测试库/)
    assert.equal(state(p.root).pending_confirm, null)
  }
}))

test('resolve: nobody else can confirm or cancel', () => withProject((p) => {
  req(p)
  for (const sender of [MEMBER, ADMIN2, '', 'ou_', ADMIN.slice(0, -1)]) {
    for (const text of ['Y', '确认', '是', 'N', '取消']) {
      const r = res(p, { sender, text })
      assert.deepEqual([r.action, r.continue], ['not-requester', false], `${sender} ${text}`)
      assert.ok(r.reply)
    }
    for (const text of ['好的', '帮我跑下测试', '今天天气不错']) {
      assert.deepEqual([res(p, { sender, text }).action, res(p, { sender, text }).continue], ['unrelated', true])
    }
  }
  assert.equal(state(p.root).pending_confirm.intent, 'drop_db')
  // 发起人之后仍可确认
  assert.equal(res(p).action, 'execute')
}))

test('resolve: messages sent before the prompt do not count (same polling batch)', () => withProject((p) => {
  req(p)
  // 发起人在看到提示之前发的「是」：不执行，回提示让他再确认一次
  const early = res(p, { text: '是', msgTime: NOW - 1 })
  assert.deepEqual([early.action, early.continue], ['stale-confirm', false])
  assert.ok(early.reply)
  // 提示之前发的其它内容：不取消，照常处理
  assert.deepEqual([res(p, { text: '顺便看下日志', msgTime: T0 + 1000 }).action, res(p, { text: '取消', msgTime: T0 + 1000 }).action], ['ignore', 'ignore'])
  assert.equal(state(p.root).pending_confirm.intent, 'drop_db')
  // 恰好等于提示时刻算提示之后
  assert.equal(res(p, { msgTime: NOW }).action, 'execute')
}))

test('resolve: the trigger message re-delivered is a duplicate, not a cancel', () => withProject((p) => {
  req(p)
  const r = res(p, { text: '清空测试数据', msgId: TRIGGER, msgTime: T0 })
  assert.deepEqual([r.action, r.continue, r.reply], ['duplicate', false, null])
  assert.equal(state(p.root).pending_confirm.intent, 'drop_db')
}))

test('resolve: expiry clears the slot', () => withProject((p) => {
  const late = NOW + confirm.TTL_MS + 1
  req(p)
  const r = res(p, { msgTime: late, now: late })
  assert.deepEqual([r.action, r.continue, r.pending], ['expired', false, null])
  assert.ok(r.reply)
  assert.equal(state(p.root).pending_confirm, null)
  // 过期后别人的消息 / 发起人的其它内容：照常处理
  for (const extra of [{ sender: MEMBER, text: 'Y' }, { text: '看下日志' }]) {
    req(p)
    const x = res(p, { ...extra, msgTime: late, now: late })
    assert.deepEqual([x.action, x.continue, x.reply], ['expired', true, null])
  }
  // 恰好到期时刻仍有效
  req(p)
  assert.equal(res(p, { msgTime: NOW + confirm.TTL_MS, now: NOW + confirm.TTL_MS }).action, 'execute')
}))

test('resolve: permission is re-checked at confirmation time', () => withProject((p) => {
  req(p)
  // 等待期间发起人被移出管理员名单
  const demoted = { ...p.profile, members: { admin_open_ids: [ADMIN2] } }
  const r = res(p, { profile: demoted })
  assert.deepEqual([r.action, r.continue, r.pending], ['revoked', false, null])
  assert.ok(r.reply)
  assert.equal(state(p.root).pending_confirm, null)
  // 等待期间该意图被改成 group-rejected
  req(p)
  const locked = { ...p.profile, intent_permissions: { ...p.profile.intent_permissions, drop_db: 'group-rejected' } }
  assert.equal(res(p, { profile: locked }).action, 'revoked')
}))

test('resolve: multi-chat — confirmation must come from the chat that asked', () => withProject((p) => {
  req(p, { chat: CHAT_A })
  assert.equal(state(p.root).pending_confirm.chat, CHAT_A)
  assert.deepEqual([res(p, { chat: CHAT_B }).action, res(p, { chat: CHAT_B }).continue], ['wrong-chat', false])
  // 发起人在别的群聊别的事：不取消
  assert.equal(res(p, { chat: CHAT_B, text: '看下日志' }).action, 'unrelated')
  assert.equal(state(p.root).pending_confirm.intent, 'drop_db')
  assert.equal(res(p, { chat: CHAT_A }).action, 'execute')
}))

test('resolve: malformed pending is dropped, never executed; corrupt state throws', () => withProject((p) => {
  const file = path.join(p.root, '.cc-bot/runtime/state.json')
  for (const bad of ['yes', 1, [], {}, { intent: 'drop_db' }, { intent: 'drop_db', sender: ADMIN, msg_id: TRIGGER }, { intent: 'drop_db', sender: ADMIN, msg_id: TRIGGER, requested_at: 'x', expires_at: NOW + 1 }]) {
    fs.writeFileSync(file, JSON.stringify({ last_processed_time: String(T0), pending_confirm: bad, paused: false }))
    assert.deepEqual([res(p).action, res(p).continue], ['none', true], JSON.stringify(bad))
    assert.equal(state(p.root).pending_confirm, null)
  }
  fs.writeFileSync(file, '{not json')
  assert.throws(() => res(p))
  assert.throws(() => req(p))
  fs.rmSync(file)
  assert.throws(() => res(p))
}))

test('clear + audit trail + locale', () => withProject((p) => {
  assert.deepEqual(confirm.clear({ projectRoot: p.root }), { cleared: false })
  req(p)
  assert.deepEqual(confirm.clear({ projectRoot: p.root }), { cleared: true })
  assert.equal(state(p.root).pending_confirm, null)
  req(p); res(p)
  const log = fs.readFileSync(path.join(p.root, '.cc-bot/runtime/events.log'), 'utf8')
  for (const k of ['|request|', '|clear', '|execute|']) assert.ok(log.includes('BOT_INFO|confirm.js' + k), k)

  // slack 默认英文，locale 可覆盖
  const en = { ...p.profile, im: { type: 'slack' } }
  assert.match(req(p, { profile: en }).reply, /confirm/i)
  assert.match(res(p, { profile: en, sender: MEMBER }).reply, /requested/i)
  assert.match(res(p, { profile: { ...en, im: { type: 'slack', locale: 'zh-CN' } }, sender: MEMBER }).reply, /发起人/)
}))

test('classify / normalize', () => {
  assert.deepEqual(['Y', ' 是 ', '确认!', '取消', '好的', '跑测试', '', null].map(confirm.classify), ['confirm', 'confirm', 'confirm', 'cancel', 'ack', 'other', 'other', 'other'])
  // 整条相等才算：带了别的字就不是确认词
  for (const t of ['确认删除', '是的', 'Y 吧', '不确认', 'yes please', '确认 确认']) assert.notEqual(confirm.classify(t), 'confirm', t)
  assert.equal(confirm.normalize('<@U0ABC> @bot  Y。 '), 'y')
})

test('CLI round trip', () => withProject((p) => {
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  const json = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) }
  const base = ['--project', p.root]
  assert.deepEqual([run().status, run('--help').status, run('bogus', ...base).status], [0, 0, 2])
  assert.equal(run('show').status, 1)
  assert.equal(run('resolve', ...base, '--sender', ADMIN, '--text', 'Y').status, 1) // 缺 --msg-time
  assert.deepEqual(json('show', ...base), { pending: null, expired: false })

  const now = Date.now()
  const r = json('request', ...base, '--sender', ADMIN, '--intent', 'drop_db', '--msg-id', TRIGGER, '--msg-time', String(now - 5000), '--summary', '清空测试库')
  assert.equal(r.action, 'requested')
  assert.equal(json('show', ...base).pending.intent, 'drop_db')
  // --text 的值可以以 -- 开头；缺值的 --chat 不吞后面的 flag
  assert.equal(json('resolve', ...base, '--sender', MEMBER, '--msg-id', 'om_x', '--msg-time', String(now + 1000), '--text', '--force').action, 'unrelated')
  assert.equal(json('resolve', ...base, '--sender', MEMBER, '--chat', '--msg-id', 'om_x', '--msg-time', String(now + 1000), '--text', 'Y').action, 'not-requester')
  assert.equal(json('resolve', ...base, '--sender', ADMIN, '--msg-id', 'om_y', '--msg-time', String(now + 2000), '--text', '确认').action, 'execute')
  assert.equal(json('resolve', ...base, '--sender', ADMIN, '--msg-id', 'om_y', '--msg-time', String(now + 2000), '--text', '确认').action, 'none')
  assert.deepEqual(json('clear', ...base), { cleared: false })
  assert.equal(json('request', ...base, '--sender', MEMBER, '--intent', 'drop_db', '--msg-id', TRIGGER, '--msg-time', String(now)).action, 'refused')
}))
