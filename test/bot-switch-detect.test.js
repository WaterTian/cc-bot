// Regression suite for runtime/bot-switch-detect.js (issue #18) — pins behaviour as of v0.1.52.
// Tests marked PINNED document gaps / over-matching that still exist; they are not endorsements.
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const sw = require('../runtime/bot-switch-detect')
const CLI = path.join(__dirname, '..', 'runtime', 'bot-switch-detect.js')
const TRIPWIRE = 'group-bot-switch.tripwire'
const TTL = 60_000

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccbot-test-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

let seq = 0
// fresh project root per test; .cc-bot/runtime is NOT created up front
const newProject = () => {
  const root = path.join(tmp, `p${++seq}`)
  fs.mkdirSync(root)
  return { root, rt: path.join(root, '.cc-bot', 'runtime'), file: path.join(root, '.cc-bot', 'runtime', TRIPWIRE) }
}
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
const gate = (root, ...extra) => run('gate', '--project', root, ...extra).status
const entry = (ageMs = 0) => ({
  msg_id: 'om_test1', sender: 'ou_test1', content: '关闭', ts: Date.now() - ageMs, by: 'bare', keyword: '关闭',
})
const matched = (text) => sw.detect(text).matched

test('zh bare tokens: whole-message match, trailing punctuation / whitespace stripped', () => {
  assert.deepEqual([...sw.SWITCH_BARE_TOKENS].sort(), ['关闭', '下线', '暂停', '开启', '启动', '上线'].sort())
  for (const token of sw.SWITCH_BARE_TOKENS) {
    for (const text of [token, ` ${token} \n`, `${token}。`, `${token}！！`, `${token}?!`, `${token}.`, `${token} 。`]) {
      assert.deepEqual(sw.detect(text), { matched: true, by: 'bare', keyword: token }, JSON.stringify(text))
    }
  }
})

test('zh "<verb> bot" patterns (off and on), case- and whitespace-insensitive', () => {
  const off = ['关bot', '关闭bot', '关 闭 bot', '停bot', '暂停 bot', '下线bot', '帮我关闭 Bot 吧']
  const on = ['开bot', '开启bot', '打开bot', '启动bot', '上线 BOT', '开 Bot']
  for (const text of [...off, ...on]) {
    const r = sw.detect(text)
    assert.deepEqual([r.matched, r.by], [true, 'pattern'], text)
    assert.match(r.keyword, /bot$/i)
  }
  assert.equal(sw.detect('关闭bot').keyword, '关闭bot')
  // PINNED: first matching pattern wins, so the reported keyword can be a suffix of what was typed
  assert.equal(sw.detect('暂停 bot').keyword, '停 bot')
  assert.equal(sw.detect('打开bot').keyword, '开bot')
})

test('en patterns (off and on)', () => {
  const off = ['stop bot', 'Stop the bot', 'kill bot', 'shut down the bot', 'shutdown bot', 'turn off bot',
    'disable bot', 'pause the bot', 'bot off', 'BOT OFFLINE', 'please stop the bot.', 'stop  the\nbot']
  const on = ['start bot', 'launch the bot', 'turn on the bot', 'enable bot', 'bring up bot', 'bring online the bot',
    'bot on', 'bot online']
  for (const text of [...off, ...on]) assert.deepEqual([matched(text), sw.detect(text).by], [true, 'pattern'], text)
  assert.equal(sw.detect('Stop the bot').keyword, 'Stop the bot')
  // reordered phrasing is caught by the "bot + on/off" pattern
  assert.equal(sw.detect('turn the bot off').keyword, 'bot off')
  assert.equal(sw.detect('take the bot offline').keyword, 'bot offline')
})

test('near-misses and non-string input do not trigger', () => {
  const quiet = [
    '请把这个弹窗关闭', '关闭弹窗', '上线前先跑一遍测试', '服务启动失败了', '这个按钮点了开不了bot页面',
    '关', '开', '停', 'stop', 'start', 'off', 'shutdown', 'stopbot', 'stop robot', 'robot on',
    'please stop the bots', 'stop botting', 'hello', '', '   ',
  ]
  for (const text of quiet) assert.deepEqual(sw.detect(text), { matched: false }, JSON.stringify(text))
  for (const odd of [null, undefined, 0, 123, false, {}, []]) assert.deepEqual(sw.detect(odd), { matched: false })
  // other types are String()-coerced, so a one-element array still matches
  assert.equal(matched(['关闭']), true)
})

test('bare tokens: leading / trailing @-mentions are stripped before comparison', () => {
  const hits = ['@_user_1 关闭', '@bot 关闭', '关闭 @bot', '  @bot   关闭！', '@a @b 关闭。', '@bot 关闭 @other', '关闭。 @bot', '关闭 @bot。', '<@U0TEST> 关闭', '关闭 <@U0TEST>']
  for (const text of hits) assert.deepEqual(sw.detect(text), { matched: true, by: 'bare', keyword: '关闭' }, text)
  for (const token of sw.SWITCH_BARE_TOKENS) assert.equal(sw.detect(`@_user_1 ${token}`).keyword, token)
  // patterns still run on the full text
  assert.equal(sw.detect('@bot stop the bot').by, 'pattern')

  // an @ inside ordinary text, or a mention with nothing switch-like around it, does not match
  const quiet = ['关闭 @bot 的通知', '把报告发到 a@b.c 然后关闭', '关闭 a@b.c', 'a@b.c 关闭', '@bot', '@bot @other', '@bot 你好', '@ 关闭']
  for (const text of quiet) assert.deepEqual(sw.detect(text), { matched: false }, text)
  // PINNED limits: a mention is "@ + non-space run" delimited by whitespace, so these are not stripped
  for (const text of ['@Claude Bot 关闭', '关闭 @Claude Bot', '关闭@bot', '@bot关闭', '<@U0TEST>关闭']) {
    assert.deepEqual(sw.detect(text), { matched: false }, text)
  }
})

test('PINNED gaps: switch-like wording that is NOT detected today', () => {
  const missed = [
    '停止', '关掉', '关了', '关机', '打开', '停止bot', '关掉bot', '重启bot', 'restart bot',
    // bare token only matches when it is the entire message (edge @-mentions aside): other prefixes / suffixes defeat it
    '请关闭', '关闭吧', '关闭\n下线',
    // only 。！？!?,. and whitespace are stripped from the tail
    '关闭~', '关闭，', '关闭、', '关闭；', '关闭…', '「关闭」',
  ]
  for (const text of missed) assert.equal(matched(text), false, JSON.stringify(text))
})

test('PINNED over-matching: accepted false positives (unanchored / negated / mid-sentence)', () => {
  const noisy = ['打开 bottom sheet', '停 bottle', '开bottom', 'the bot on the left is fine', 'bot on the server crashed',
    '别关bot', "don't stop the bot", '关闭bot的日志功能在哪', '关闭bot吗？']
  for (const text of noisy) assert.equal(sw.detect(text).by, 'pattern', text)
})

test('tripwire lifecycle: write -> read (not consumed) -> gate refuses -> clear -> gate passes', () => {
  const { root, rt, file } = newProject()
  assert.equal(sw.readFreshTripwire(rt, TTL), null)
  const e = entry()
  sw.writeTripwire(rt, e) // creates the missing runtime dir
  assert.deepEqual(fs.readdirSync(rt), [TRIPWIRE]) // atomic write leaves no tmp file behind
  assert.deepEqual(sw.readFreshTripwire(rt, TTL), e)
  assert.deepEqual(sw.readFreshTripwire(rt, TTL), e) // reading does not delete

  const r = run('gate', '--project', root)
  assert.equal(r.status, 1)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(out.entry, e)
  assert.equal(out.ttl_ms, TTL)
  assert.match(out.reply_template_zh, /主会话/)
  assert.match(out.reply_template_en, /main session/)
  // PINNED: the gate never clears the tripwire itself — it keeps refusing until TTL or an explicit clear
  assert.equal(gate(root), 1)
  assert.ok(fs.existsSync(file))

  sw.writeTripwire(rt, { ...e, msg_id: 'om_test2' }) // overwrite keeps a single record
  assert.equal(sw.readFreshTripwire(rt, TTL).msg_id, 'om_test2')

  sw.clearTripwire(rt)
  assert.equal(fs.existsSync(file), false)
  assert.equal(sw.readFreshTripwire(rt, TTL), null)
  assert.equal(gate(root), 0)
  assert.doesNotThrow(() => sw.clearTripwire(rt)) // idempotent
})

test('tripwire expiry and --ttl-ms handling', () => {
  const { root, rt } = newProject()
  sw.writeTripwire(rt, entry(TTL + 1000))
  assert.equal(sw.readFreshTripwire(rt, TTL), null)
  assert.equal(gate(root), 0) // default ttl is 60s
  assert.equal(gate(root, '--ttl-ms', '120000'), 1)

  sw.writeTripwire(rt, entry(5000))
  assert.equal(sw.readFreshTripwire(rt, TTL).msg_id, 'om_test1')
  assert.equal(sw.readFreshTripwire(rt, 1000), null)
  assert.equal(gate(root), 1)
  assert.equal(gate(root, '--ttl-ms', '1000'), 0)
  // unusable --ttl-ms values (NaN / 0) fall back to 60s rather than disabling the gate
  for (const bad of ['abc', '0']) assert.equal(gate(root, '--ttl-ms', bad), 1, bad)
  // PINNED: a negative ttl is taken literally -> always expired -> gate open
  assert.equal(gate(root, '--ttl-ms', '-1'), 0)
  // PINNED: a valueless --ttl-ms parses as boolean true -> Number(true) = 1ms -> gate open
  assert.equal(gate(root, '--ttl-ms'), 0)
  // PINNED: ttl omitted / NaN in the API -> never expires
  assert.notEqual(sw.readFreshTripwire(rt), null)
  assert.notEqual(sw.readFreshTripwire(rt, NaN), null)

  // a future ts (clock skew) stays fresh — fail-closed until cleared
  sw.writeTripwire(rt, entry(-86_400_000))
  assert.equal(gate(root), 1)
  // numeric-string ts is accepted
  sw.writeTripwire(rt, { ts: String(Date.now()) })
  assert.equal(gate(root), 1)
})

test('PINNED fail-open: missing / corrupt / ts-less tripwire reads as "no tripwire" and the gate passes', () => {
  const { root, rt, file } = newProject()
  assert.equal(gate(path.join(root, 'no-such-project')), 0)
  assert.equal(gate(root), 0)
  assert.equal(fs.existsSync(rt), false) // gate is read-only: it does not create the runtime dir

  fs.mkdirSync(rt, { recursive: true })
  const bad = ['', '{"ts":', 'not json', 'null', '[1]', '5', '{"msg_id":"om_test1"}', '{"ts":0}', '{"ts":"abc"}',
    '{"ts":null}', '{"ts":true}', '{"ts":-1}']
  for (const content of bad) {
    fs.writeFileSync(file, content)
    assert.equal(sw.readFreshTripwire(rt, TTL), null, content)
    assert.equal(gate(root), 0, content)
  }

  // tripwire path occupied by a directory: unreadable, and a later write is swallowed silently
  fs.rmSync(file)
  fs.mkdirSync(file)
  assert.equal(sw.readFreshTripwire(rt, TTL), null)
  assert.doesNotThrow(() => sw.writeTripwire(rt, entry()))
  assert.ok(fs.statSync(file).isDirectory())
  assert.deepEqual(fs.readdirSync(rt), [TRIPWIRE]) // failed atomic write cleaned up its tmp file
  assert.equal(gate(root), 0)
  assert.doesNotThrow(() => sw.clearTripwire(rt))

  // runtime "dir" is a regular file: write / read / clear all swallow the error
  const notDir = path.join(root, 'plain-file')
  fs.writeFileSync(notDir, 'x')
  assert.doesNotThrow(() => sw.writeTripwire(notDir, entry()))
  assert.equal(sw.readFreshTripwire(notDir, TTL), null)
  assert.doesNotThrow(() => sw.clearTripwire(notDir))
  assert.equal(fs.readFileSync(notDir, 'utf8'), 'x')
})

test('CLI: check output, usage and argument errors', () => {
  let r = run('check', '--content', '关闭')
  assert.equal(r.status, 0)
  assert.deepEqual(JSON.parse(r.stdout), { matched: true, by: 'bare', keyword: '关闭' })
  assert.deepEqual(JSON.parse(run('check', '--content', 'stop the bot').stdout).by, 'pattern')
  assert.deepEqual(JSON.parse(run('check', '--content', 'hello').stdout), { matched: false })

  r = run('check')
  assert.deepEqual([r.status, r.stdout], [2, ''])
  assert.match(r.stderr, /--content required/)
  r = run('gate')
  assert.equal(r.status, 2)
  assert.match(r.stderr, /--project required/)
  assert.equal(run('bogus').status, 2)
  for (const args of [[], ['--help'], ['-h']]) {
    r = run(...args)
    assert.equal(r.status, 0)
    assert.match(r.stdout, /^Usage:/)
  }
  // PINNED: content starting with "--" is parsed as a flag, so --content becomes boolean true -> no match
  assert.deepEqual(JSON.parse(run('check', '--content', '--stop bot').stdout), { matched: false })
  assert.equal(matched('--stop bot'), true)
})
