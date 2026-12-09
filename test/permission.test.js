// Regression suite for runtime/permission.js — pins behaviour as of v0.1.52.
// Tests marked PINNED document fail-open / surprising paths that still exist; they are not endorsements.
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const permission = require('../runtime/permission')
const CLI = path.join(__dirname, '..', 'runtime', 'permission.js')

// IDs are assembled at runtime: the pre-commit scanner rejects real-looking literals
const ADMIN = 'ou_' + 'a1b2c3d4'.repeat(2)
const MEMBER = 'ou_' + 'e5f6a7b8'.repeat(2)

const PERMS = { open_op: 'public', ship: 'admin', wipe: 'admin-confirm', locked: 'group-rejected' }
const profile = (extra) => Object.assign({ members: { admin_open_ids: [ADMIN] }, intent_permissions: { ...PERMS } }, extra)
const check = (senderOpenId, intentKey, p = profile()) => permission.check({ senderOpenId, intentKey, profile: p })
const decide = (...args) => check(...args).decision

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccbot-test-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

test('decision matrix: every level x admin/member', () => {
  const matrix = [
    // intent, level, admin decision, member decision
    ['open_op', 'public', 'allow', 'allow'],
    ['ship', 'admin', 'allow', 'reject'],
    ['wipe', 'admin-confirm', 'confirm-needed', 'reject'],
    ['locked', 'group-rejected', 'group-rejected', 'group-rejected'],
  ]
  for (const [intent, level, asAdmin, asMember] of matrix) {
    const a = check(ADMIN, intent)
    const m = check(MEMBER, intent)
    assert.deepEqual([a.decision, a.role, a.level], [asAdmin, 'admin', level], `admin ${intent}`)
    assert.deepEqual([m.decision, m.role, m.level], [asMember, 'member', level], `member ${intent}`)
    assert.equal(typeof a.reason, 'string')
  }
})

test('unlisted intent defaults to public, with or without an intent_permissions table', () => {
  assert.equal(check(MEMBER, 'run_tests').level, 'public')
  assert.equal(decide(MEMBER, 'run_tests'), 'allow')
  assert.equal(decide(MEMBER, 'run_tests', { members: { admin_open_ids: [ADMIN] } }), 'allow')
  // explicit null counts as "not declared"
  assert.equal(decide(MEMBER, 'ship', profile({ intent_permissions: { ship: null } })), 'allow')
  // template.json ships a prose `_comment` key inside intent_permissions: it is not an intent (intent.js skips it),
  // and as an invalid level value it now resolves to admin-only rather than public
  assert.equal(decide(MEMBER, '_comment', profile({ intent_permissions: { _comment: 'docs' } })), 'reject')
})

test('built-in intents: level table, public for members, bot_switch rejected even for admin', () => {
  assert.deepEqual(permission.knownIntentLevels(), {
    hud: 'public', help: 'public', query_progress: 'public', query_todo: 'public',
    visual_bug_report: 'public', unknown: 'public', bot_switch: 'group-rejected',
  })
  for (const key of ['hud', 'help', 'query_progress', 'query_todo', 'visual_bug_report', 'unknown']) {
    assert.equal(decide(MEMBER, key), 'allow', key)
  }
  assert.equal(decide(ADMIN, 'bot_switch'), 'group-rejected')
  assert.equal(decide(MEMBER, 'bot_switch'), 'group-rejected')
  // the table cannot be mutated through the exports
  assert.ok(Object.isFrozen(permission.BUILTIN_LEVELS))
  permission.knownIntentLevels().bot_switch = 'public'
  assert.equal(permission.knownIntentLevels().bot_switch, 'group-rejected')
})

test('built-in levels win over intent_permissions (both directions)', () => {
  const p = profile({ intent_permissions: { bot_switch: 'public', hud: 'admin', visual_bug_report: 'admin-confirm' } })
  assert.equal(decide(ADMIN, 'bot_switch', p), 'group-rejected')
  // PINNED: a profile cannot tighten a built-in either — the override is silently ignored
  assert.equal(decide(MEMBER, 'hud', p), 'allow')
  assert.equal(decide(MEMBER, 'visual_bug_report', p), 'allow')
})

test('empty or missing admin list: everyone is a member', () => {
  const shapes = [{}, { members: null }, { members: {} }, { members: { admin_open_ids: [] } }, { members: { admin_open_ids: null } }]
  for (const shape of shapes) {
    const p = Object.assign({ intent_permissions: { ...PERMS } }, shape)
    const r = check(ADMIN, 'ship', p)
    assert.deepEqual([r.decision, r.role], ['reject', 'member'], JSON.stringify(shape))
    assert.equal(decide(ADMIN, 'wipe', p), 'reject')
    assert.equal(decide('', 'ship', p), 'reject')
    assert.equal(decide(undefined, 'ship', p), 'reject')
  }
})

test('malformed input: missing or non-object profile and missing intent throw', () => {
  for (const bad of [null, undefined, 0, '', false, 'str', [], [{}], 7, true]) {
    for (const [senderOpenId, intentKey] of [[ADMIN, 'ship'], [MEMBER, 'run_tests'], [MEMBER, 'hud']]) {
      assert.throws(() => permission.check({ senderOpenId, intentKey, profile: bad }), /profile required/, JSON.stringify(bad))
    }
  }
  assert.throws(() => permission.check({ senderOpenId: ADMIN, intentKey: 'ship' }), /profile required/)
  assert.throws(() => check(ADMIN, ''), /intentKey required/)
  assert.throws(() => check(ADMIN, undefined), /intentKey required/)
  assert.throws(() => permission.check(), TypeError)
})

test('malformed admin list: every shape yields member / reject on admin-level intents, never throws', () => {
  const blank = 'ou_' + 'x'.repeat(16)
  const shapes = [
    `${ADMIN},${blank}`, '', ' ', { [ADMIN]: true }, { 0: ADMIN, length: 1 }, 42, 0, true, false, // not an array
    [[ADMIN]], [{ open_id: ADMIN }], [` ${ADMIN}`, `${ADMIN} `, ADMIN.toUpperCase(), ADMIN.slice(0, -1)], // no exact string entry
    ['', ' ', null, undefined, NaN, 0, false], // blank / non-string entries
  ]
  for (const list of shapes) {
    const p = profile({ members: { admin_open_ids: list } })
    for (const sender of [ADMIN, MEMBER, '', ' ', 'ou_', ADMIN.slice(3, 7), null, undefined, NaN, 0, false]) {
      for (const intent of ['ship', 'wipe', 'deploy']) {
        const r = check(sender, intent, p)
        assert.deepEqual([r.decision, r.role], ['reject', 'member'], `${JSON.stringify(list)} / ${String(sender)} / ${intent}`)
      }
      assert.equal(decide(sender, 'open_op', p), 'allow')
    }
  }
  // a single string is treated as a one-entry list: exact match only, no substring matching
  const single = profile({ members: { admin_open_ids: ADMIN } })
  assert.deepEqual([check(ADMIN, 'ship', single).role, decide(ADMIN, 'ship', single)], ['admin', 'allow'])
  for (const sender of ['', 'ou_', ADMIN.slice(0, -1), ADMIN.slice(3, 7), MEMBER, null, undefined]) {
    assert.deepEqual([check(sender, 'ship', single).role, decide(sender, 'ship', single)], ['member', 'reject'], String(sender))
  }
  // junk entries do not disable the valid ones next to them
  const mixed = profile({ members: { admin_open_ids: [null, '', 42, ADMIN, {}] } })
  assert.deepEqual([check(ADMIN, 'ship', mixed).role, decide(ADMIN, 'wipe', mixed)], ['admin', 'confirm-needed'])
  assert.equal(check(MEMBER, 'ship', mixed).role, 'member')
})

test('level strings are normalised (trim + lowercase) before validation', () => {
  const cases = [['Admin', 'admin', 'allow', 'reject'], ['ADMIN', 'admin', 'allow', 'reject'], [' admin\n', 'admin', 'allow', 'reject'],
    ['Admin-Confirm ', 'admin-confirm', 'confirm-needed', 'reject'], ['PUBLIC', 'public', 'allow', 'allow'],
    [' Group-Rejected', 'group-rejected', 'group-rejected', 'group-rejected']]
  for (const [raw, level, asAdmin, asMember] of cases) {
    const p = profile({ intent_permissions: { ship: raw } })
    assert.deepEqual([check(ADMIN, 'ship', p).decision, check(ADMIN, 'ship', p).level], [asAdmin, level], raw)
    assert.equal(decide(MEMBER, 'ship', p), asMember, raw)
    assert.doesNotMatch(check(ADMIN, 'ship', p).reason, /无效/)
    assert.equal(permission.levelFor('ship', p), level)
  }
})

test('invalid level value fails closed: admin-only, and the reason names the bad key', () => {
  for (const bad of ['admin_confirm', 'admin confirm', 'root', 'private', 'yes', '', ' ', 0, 1, true, false, ['admin'], { level: 'admin' }]) {
    const p = profile({ intent_permissions: { ship: bad, deploy_app: bad } })
    const m = check(MEMBER, 'ship', p)
    const a = check(ADMIN, 'ship', p)
    assert.deepEqual([m.decision, m.role, m.level], ['reject', 'member', 'admin'], JSON.stringify(bad))
    assert.deepEqual([a.decision, a.role, a.level], ['allow', 'admin', 'admin'], JSON.stringify(bad))
    for (const r of [m, a]) assert.match(r.reason, /intent_permissions\.ship 的值无效/)
    assert.match(a.reason, /^admin auto-approved/)
    assert.match(m.reason, /^该操作需要管理员授权/)
    assert.equal(decide(MEMBER, 'deploy_app', p), 'reject')
  }
  // a valid declaration carries no such note
  assert.equal(check(ADMIN, 'ship').reason, 'admin auto-approved')
  assert.equal(check(MEMBER, 'ship').reason, '该操作需要管理员授权')
})

test('dangerous-name defence: undeclared high-risk names default to admin', () => {
  const risky = ['deploy', 'Deploy_prod', 'DEPLOY', 'publish', 'release_notes', 'push_to_main', 'drop_db', 'delete_user',
    'remove_x', 'reset_db', 'restart_x', 'kill_all', 'purge_cache', 'prod_sync', 'production', 'my-deploy', 'app-publish', 'x-prod']
  const p = { members: { admin_open_ids: [ADMIN] } }
  for (const key of risky) {
    assert.ok(permission.isHighRiskName(key), key)
    assert.equal(permission.levelFor(key, p), 'admin', key)
    assert.equal(decide(MEMBER, key, p), 'reject', key)
    assert.equal(decide(ADMIN, key, p), 'allow', key)
  }
  // explicit declaration wins: owner may open it up or tighten it
  assert.equal(decide(MEMBER, 'deploy', profile({ intent_permissions: { deploy: 'public' } })), 'allow')
  assert.equal(decide(ADMIN, 'deploy', profile({ intent_permissions: { deploy: 'admin-confirm' } })), 'confirm-needed')
})

test('PINNED: dangerous-name defence is anchored — these near-misses stay public', () => {
  const misses = ['do_deploy', 'wx_deploy', 'delete', 'deleteAll', 'drop', 'restart', 'force_push', 'rm_rf', 'wipe_db', ' deploy']
  for (const key of misses) {
    assert.equal(permission.isHighRiskName(key), false, key)
    assert.equal(decide(MEMBER, key, { members: { admin_open_ids: [ADMIN] } }), 'allow', key)
  }
  // built-in lookup is exact-match too: case / whitespace variants of bot_switch are ordinary public intents
  for (const key of ['Bot_Switch', 'BOT_SWITCH', 'bot_switch ', 'stop_bot']) assert.equal(decide(MEMBER, key), 'allow', key)
})

test('PINNED: Object.prototype keys as intent names are rejected for everyone (level is not a string)', () => {
  for (const key of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
    assert.equal(decide(MEMBER, key), 'reject', key)
    assert.equal(decide(ADMIN, key), 'reject', key)
    assert.equal(permission.VALID_LEVELS.has(check(ADMIN, key).level), false, key)
  }
})

test('a non-admin sender never gets an admin-level allow (well-formed admin list)', () => {
  const senders = [undefined, null, '', ' ', 0, 1, false, true, NaN, {}, [], [ADMIN], { open_id: ADMIN }, MEMBER,
    ADMIN.slice(0, -1), ADMIN + 'x', ' ' + ADMIN, ADMIN + '\n', ADMIN.toUpperCase(), ADMIN.slice(3),
    'admin', '*', 'length', '0', '__proto__', 'constructor', 'includes']
  const p = profile({ members: { admin_open_ids: [ADMIN, 'ou_' + 'x'.repeat(16)] } })
  for (const sender of senders) {
    for (const intent of ['ship', 'wipe', 'deploy', 'prod_sync']) {
      const r = check(sender, intent, p)
      assert.deepEqual([r.decision, r.role], ['reject', 'member'], `${String(sender)} / ${intent}`)
    }
    assert.equal(decide(sender, 'locked', p), 'group-rejected')
  }
})

test('CLI: check / levels / error exits against a temp project', () => {
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  const out = (...args) => JSON.parse(run(...args).stdout)
  const file = path.join(tmp, '.cc-bot', 'profiles', 'active.json')
  const base = ['check', '--project', tmp]

  // no profile yet -> exit 1, nothing on stdout
  let r = run(...base, '--sender', ADMIN, '--intent', 'hud')
  assert.deepEqual([r.status, r.stdout], [1, ''])
  assert.match(r.stderr, /^ERROR: profile read failed/)

  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (const broken of ['{bad', '', 'null', '[]', '"str"', '7']) {
    fs.writeFileSync(file, broken)
    r = run(...base, '--sender', ADMIN, '--intent', 'ship')
    assert.deepEqual([r.status, r.stdout], [1, ''], JSON.stringify(broken))
  }

  fs.writeFileSync(file, JSON.stringify(profile()))
  assert.deepEqual(out(...base, '--sender', ADMIN, '--intent', 'ship'),
    { decision: 'allow', role: 'admin', level: 'admin', reason: 'admin auto-approved' })
  assert.equal(out(...base, '--sender', ADMIN, '--intent', 'wipe').decision, 'confirm-needed')
  assert.equal(out(...base, '--sender', ADMIN, '--intent', 'bot_switch').decision, 'group-rejected')
  assert.equal(out(...base, '--sender', MEMBER, '--intent', 'ship').decision, 'reject')
  // omitted or valueless --sender -> member
  assert.equal(out(...base, '--intent', 'ship').role, 'member')
  assert.equal(out(...base, '--sender', '--intent', 'ship').decision, 'reject')
  // PINNED: valueless --intent parses as boolean true -> treated as an unlisted public intent
  assert.equal(out(...base, '--sender', MEMBER, '--intent').decision, 'allow')

  assert.match(run(...base, '--sender', ADMIN).stderr, /--intent required/)
  assert.equal(run(...base, '--sender', ADMIN).status, 1)
  assert.equal(run('check', '--intent', 'ship').status, 1)
  assert.equal(run('bogus').status, 2)
  assert.deepEqual([run().status, run('--help').status], [0, 0])
  assert.deepEqual(out('levels'), permission.knownIntentLevels())

  // malformed admin list: nobody is admin, exit 0 with a normal reject (no crash)
  for (const list of [ADMIN.slice(0, -1), {}, ['']]) {
    fs.writeFileSync(file, JSON.stringify(profile({ members: { admin_open_ids: list } })))
    for (const args of [['--intent', 'ship'], ['--sender', ADMIN, '--intent', 'ship']]) {
      r = run(...base, ...args)
      assert.equal(r.status, 0)
      assert.deepEqual([JSON.parse(r.stdout).decision, JSON.parse(r.stdout).role], ['reject', 'member'])
    }
  }
  // invalid level value: admin still allowed, reason explains why it is admin-only
  fs.writeFileSync(file, JSON.stringify(profile({ intent_permissions: { ship: 'admim' } })))
  assert.match(out(...base, '--sender', ADMIN, '--intent', 'ship').reason, /intent_permissions\.ship 的值无效/)
  assert.equal(out(...base, '--sender', MEMBER, '--intent', 'ship').decision, 'reject')
})
