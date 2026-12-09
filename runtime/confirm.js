#!/usr/bin/env node
// cc-bot 待确认（pending_confirm）状态机 — admin-confirm 级意图「先挂起、等发起人本人确认」的代码化。
//
// 把 SKILL.md §待确认 的判定从 prose 移到代码：谁能确认、什么算确认、什么会取消、何时过期，
// 全部由本文件决定；主会话只调两个子命令、按返回的 action 走。
//
// 状态存 .cc-bot/runtime/state.json 的 pending_confirm 字段（同一时刻只有一条，原子写，不动其它字段）：
//   {"intent","msg_id","sender","chat","summary","trigger_ms","requested_at","expires_at"}
//     trigger_ms    触发消息的 createTimeMs（IM 服务器时钟）
//     requested_at  写入时刻 = 确认提示发出时刻（本机时钟），expires_at = requested_at + 15 min
//
// 规则（全部 fail-closed）：
//   - request 只在 permission.js 判 confirm-needed 时才写；新的覆盖旧的（返回 replaced）
//   - 只有发起人本人、在发起的群里、用确认词、且消息晚于确认提示，才会 execute；
//     execute 前重跑一次权限判定，并且**先清空再返回**（会话中断 / 消息重复推送都不会二次执行）
//   - 早于确认提示的消息与本次待确认无关：不算确认、也不取消（轮询一批消息里排在触发消息后面的那些）
//   - 发起人发别的内容 → 取消（防止之后一句回答别的问题的「是」误触发）；ACK 类短词不算确认也不取消
//   - 其他人的任何消息都不能确认、不能取消
//
// CLI:
//   confirm.js request --project <root> --sender <id> --intent <key> --msg-id <id> --msg-time <ms> [--chat <id>] [--summary <text>]
//   confirm.js resolve --project <root> --sender <id> --text <content> --msg-id <id> --msg-time <ms> [--chat <id>]
//   confirm.js show    --project <root>
//   confirm.js clear   --project <root>

const fs = require('fs')
const path = require('path')
const { atomicWriteSync } = require('./atomic-write')
const permission = require('./permission')
const ackDetect = require('./ack-detect')

const TTL_MS = 15 * 60 * 1000
// 明确词才算数。ok / 好的 / 嗯 这类 ACK 词不在内 —— 与权限桥「泛用应答词必须带 id」同一原则
const CONFIRM_WORDS = new Set(['y', 'yes', '是', '确认', 'confirm'])
const CANCEL_WORDS = new Set(['n', 'no', '否', '取消', 'cancel'])

const TEXT = {
  'zh-CN': {
    prompt: (s) => `「${s}」属于破坏性操作，需要确认。回复 Y 或 确认 后执行，回复 N 取消，15 分钟内有效。`,
    replaced: (s) => `（之前待确认的「${s}」已取消）`,
    expired: '确认已超时，请重新发起。',
    cancelled: (s) => `已取消：${s}`,
    explicit: '请明确回复 Y 或 确认 以执行，回复 N 取消。',
    notRequester: '需由发起人本人确认。',
    wrongChat: '请在发起该操作的群里确认。',
    stale: '这条消息早于确认提示，未作为确认；如需执行请再回复一次 Y。',
    note: (s) => `待确认的「${s}」已取消`,
  },
  'en-US': {
    prompt: (s) => `"${s}" is a destructive action and needs confirmation. Reply Y or confirm to run it, N to cancel. Valid for 15 minutes.`,
    replaced: (s) => `(The earlier pending "${s}" was cancelled.)`,
    expired: 'The confirmation timed out. Please send the request again.',
    cancelled: (s) => `Cancelled: ${s}`,
    explicit: 'Please reply Y or confirm to run it, or N to cancel.',
    notRequester: 'Only the person who requested this can confirm it.',
    wrongChat: 'Please confirm in the chat where this was requested.',
    stale: 'That message was sent before the confirmation prompt, so it was not counted. Reply Y again to run it.',
    note: (s) => `The pending "${s}" was cancelled`,
  },
}

function textFor(profile) {
  const im = (profile && profile.im) || {}
  const locale = im.locale || (im.type === 'slack' ? 'en-US' : 'zh-CN')
  return TEXT[locale] || TEXT['zh-CN']
}

// 去掉首尾 @提及（lark 渲染后的 @名字 / slack <@U..>）、空白和句末标点，小写
function normalize(text) {
  return String(text == null ? '' : text)
    .replace(/<@[A-Za-z0-9]+>/g, ' ')
    .trim()
    .replace(/^(?:@\S+\s+)+/u, '')
    .replace(/(?:\s+@\S+)+$/u, '')
    .replace(/[。！？!?,.，~～\s]+$/u, '')
    .trim()
    .toLowerCase()
}

function classify(text) {
  const t = normalize(text)
  if (CONFIRM_WORDS.has(t)) return 'confirm'
  if (CANCEL_WORDS.has(t)) return 'cancel'
  let ack = false
  try { ack = !!ackDetect.detect(String(text == null ? '' : text)).isAck } catch {}
  return ack ? 'ack' : 'other'
}

function paths(projectRoot) {
  const rt = path.join(projectRoot, '.cc-bot', 'runtime')
  return { state: path.join(rt, 'state.json'), events: path.join(rt, 'events.log') }
}

function readState(projectRoot) {
  const file = paths(projectRoot).state
  let st
  try { st = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new Error(`state read failed (${file}): ${e.message}`) }
  if (!st || typeof st !== 'object' || Array.isArray(st)) throw new Error(`state malformed (${file})`)
  return st
}

function writePending(projectRoot, state, pending) {
  atomicWriteSync(paths(projectRoot).state, JSON.stringify({ ...state, pending_confirm: pending }))
}

function audit(projectRoot, line) {
  try { fs.appendFileSync(paths(projectRoot).events, `${new Date().toISOString()} BOT_INFO|confirm.js|${line}\n`) } catch {}
}

// 形状不对的 pending 一律当不存在（fail-closed：读不懂就不执行）
function validPending(p) {
  return !!(p && typeof p === 'object' && typeof p.intent === 'string' && p.intent && typeof p.sender === 'string' && p.sender &&
    typeof p.msg_id === 'string' && Number.isFinite(p.requested_at) && Number.isFinite(p.expires_at))
}

function toMs(v, name) {
  const n = Number(v)
  if (v === undefined || v === true || v === '' || !Number.isFinite(n) || n <= 0) throw new Error(`${name} required (epoch ms)`)
  return n
}

function request({ projectRoot, profile, sender, intent, msgId, msgTime, chat, summary, now = Date.now() }) {
  if (!sender || typeof sender !== 'string') throw new Error('sender required')
  if (!intent || typeof intent !== 'string') throw new Error('intent required')
  if (!msgId || typeof msgId !== 'string') throw new Error('msgId required')
  const triggerMs = toMs(msgTime, 'msgTime')
  const T = textFor(profile)
  const perm = permission.check({ senderOpenId: sender, intentKey: intent, profile })
  if (perm.decision !== 'confirm-needed') {
    return { action: 'refused', decision: perm.decision, reply: null, reason: perm.reason, pending: null }
  }
  const state = readState(projectRoot)
  const old = validPending(state.pending_confirm) && state.pending_confirm.expires_at > now ? state.pending_confirm : null
  const label = String(summary && summary !== true ? summary : intent).slice(0, 80)
  const pending = {
    intent, msg_id: msgId, sender, chat: chat && chat !== true ? String(chat) : '', summary: label,
    trigger_ms: triggerMs, requested_at: now, expires_at: now + TTL_MS,
  }
  writePending(projectRoot, state, pending)
  audit(projectRoot, `request|intent=${intent}|sender=${sender}|msg=${msgId}${old ? `|replaced=${old.intent}` : ''}`)
  return { action: 'requested', reply: T.prompt(label) + (old ? ' ' + T.replaced(old.summary || old.intent) : ''), pending, replaced: old }
}

// → { action, continue, reply, note, pending }
//   continue=true  这条消息照常走后续流程（ACK 判定 / 意图识别）；note 非空时带进它的回复里
//   continue=false 这条消息到此为止：reply 非空就回群，然后推进 state
//   action=execute 时 pending 是刚被清掉的那条 —— 按 pending.intent 执行，回复原触发消息 pending.msg_id
function resolve({ projectRoot, profile, sender, text, msgId, msgTime, chat, now = Date.now() }) {
  const msgMs = toMs(msgTime, 'msgTime')
  const T = textFor(profile)
  const state = readState(projectRoot)
  const raw = state.pending_confirm
  if (raw === null || raw === undefined) return { action: 'none', continue: true, reply: null, note: null, pending: null }
  if (!validPending(raw)) {
    writePending(projectRoot, state, null)
    audit(projectRoot, 'dropped-malformed')
    return { action: 'none', continue: true, reply: null, note: null, pending: null }
  }
  const p = raw
  const isRequester = typeof sender === 'string' && sender !== '' && sender === p.sender
  const kind = classify(text)
  const out = (action, cont, reply, note, pending = p) => ({ action, continue: cont, reply: reply || null, note: note || null, pending })

  if (msgId && msgId === p.msg_id) return out('duplicate', false)

  if (now > p.expires_at) {
    writePending(projectRoot, state, null)
    audit(projectRoot, `expired|intent=${p.intent}|sender=${p.sender}`)
    return isRequester && kind === 'confirm' ? out('expired', false, T.expired, null, null) : out('expired', true, null, null, null)
  }

  const otherChat = !!(p.chat && chat && chat !== true && String(chat) !== p.chat)
  if (!isRequester || otherChat) {
    if (kind === 'confirm' || kind === 'cancel') return out(isRequester ? 'wrong-chat' : 'not-requester', false, isRequester ? T.wrongChat : T.notRequester)
    return out('unrelated', true)
  }

  // 发起人、同一个群。早于确认提示的消息与本次待确认无关
  if (msgMs < p.requested_at) {
    return kind === 'confirm' ? out('stale-confirm', false, T.stale) : out('ignore', true)
  }

  if (kind === 'confirm') {
    // 先清空再放行：之后无论执行成败、消息是否重推，都不会二次执行
    writePending(projectRoot, state, null)
    const perm = permission.check({ senderOpenId: sender, intentKey: p.intent, profile })
    if (perm.decision !== 'confirm-needed') {
      audit(projectRoot, `revoked|intent=${p.intent}|sender=${sender}|decision=${perm.decision}`)
      return out('revoked', false, perm.reason, null, null)
    }
    audit(projectRoot, `execute|intent=${p.intent}|sender=${sender}|msg=${p.msg_id}|confirm_msg=${msgId || ''}`)
    return out('execute', false, null, null, p)
  }
  if (kind === 'cancel') {
    writePending(projectRoot, state, null)
    audit(projectRoot, `cancel|intent=${p.intent}|sender=${sender}`)
    return out('cancel', false, T.cancelled(p.summary || p.intent), null, null)
  }
  if (kind === 'ack') return out('ask-explicit', false, T.explicit)

  writePending(projectRoot, state, null)
  audit(projectRoot, `cancel-by-other-message|intent=${p.intent}|sender=${sender}`)
  return out('cancel-and-continue', true, null, T.note(p.summary || p.intent), null)
}

function clear({ projectRoot }) {
  const state = readState(projectRoot)
  if (state.pending_confirm === null || state.pending_confirm === undefined) return { cleared: false }
  writePending(projectRoot, state, null)
  audit(projectRoot, 'clear')
  return { cleared: true }
}

// === CLI ===

function readProfile(projectRoot) {
  const file = path.join(projectRoot, '.cc-bot', 'profiles', 'active.json')
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { throw new Error(`profile read failed (${file}): ${e.message}`) }
}

// 只认已知 flag：--text 的值可以以 -- 开头（群消息内容不受约束）
const FLAGS = new Set(['project', 'sender', 'intent', 'msg-id', 'msg-time', 'chat', 'summary', 'text'])
function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--') || !FLAGS.has(a.slice(2))) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    // 缺值：到头了，或（非自由文本的 flag）后面紧跟另一个已知 flag
    const freeText = key === 'text' || key === 'summary'
    if (next === undefined || (!freeText && next.startsWith('--') && FLAGS.has(next.slice(2)))) { args[key] = true; continue }
    args[key] = next
    i++
  }
  return args
}

function usage() {
  return [
    'Usage:',
    '  confirm.js request --project <root> --sender <id> --intent <key> --msg-id <id> --msg-time <ms> [--chat <id>] [--summary <text>]',
    '  confirm.js resolve --project <root> --sender <id> --text <content> --msg-id <id> --msg-time <ms> [--chat <id>]',
    '  confirm.js show    --project <root>',
    '  confirm.js clear   --project <root>',
    '',
    'Output:',
    '  request → {"action":"requested|refused","reply":"<确认提示>","pending":{...},"replaced":{...}|null}',
    '  resolve → {"action":"none|duplicate|unrelated|ignore|expired|not-requester|wrong-chat|stale-confirm|ask-explicit|execute|revoked|cancel|cancel-and-continue",',
    '             "continue":true|false,"reply":"..."|null,"note":"..."|null,"pending":{...}|null}',
  ].join('\n')
}

function main() {
  const [, , subcmd, ...rest] = process.argv
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    process.stdout.write(usage() + '\n')
    process.exit(0)
  }
  const a = parseArgs(rest)
  const str = (v) => (v === undefined || v === true ? '' : String(v))
  try {
    if (!['request', 'resolve', 'show', 'clear'].includes(subcmd)) {
      process.stderr.write(`unknown subcommand: ${subcmd}\n${usage()}\n`)
      process.exit(2)
    }
    if (!a.project || a.project === true) throw new Error('--project required')
    const projectRoot = a.project
    let result
    if (subcmd === 'request') {
      result = request({ projectRoot, profile: readProfile(projectRoot), sender: str(a.sender), intent: str(a.intent), msgId: str(a['msg-id']), msgTime: a['msg-time'], chat: str(a.chat), summary: str(a.summary) })
    } else if (subcmd === 'resolve') {
      result = resolve({ projectRoot, profile: readProfile(projectRoot), sender: str(a.sender), text: str(a.text), msgId: str(a['msg-id']), msgTime: a['msg-time'], chat: str(a.chat) })
    } else if (subcmd === 'show') {
      const p = readState(projectRoot).pending_confirm
      result = { pending: validPending(p) ? p : null, expired: validPending(p) ? Date.now() > p.expires_at : false }
    } else {
      result = clear({ projectRoot })
    }
    process.stdout.write(JSON.stringify(result) + '\n')
  } catch (e) {
    process.stderr.write(`ERROR: ${e && e.message || e}\n`)
    process.exit(1)
  }
}

if (require.main === module) main()

module.exports = { request, resolve, clear, classify, normalize, CONFIRM_WORDS, CANCEL_WORDS, TTL_MS }
