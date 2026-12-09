// runtime/redact.js 回归测试 — 钉住当前行为（含已知缺口），文档重构前的安全网
// 注意：敏感形态的 fixture 一律运行时拼接，别写成字面量（pre-commit-scan.sh 会拦）
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const redact = require('../runtime/redact.js')
const CLI = path.join(__dirname, '..', 'runtime', 'redact.js')

const HEX8 = 'a1b2c3d4'
const K_APP = 'app_' + 'secret'
const K_API = 'api_' + 'key'
const SECRET_VAL = 'AbCdEf' + '123456XyZ'
const SLACK_BOT = 'xox' + 'b-' + '123456-abcdef'
const SLACK_APP = 'xap' + 'p-1-' + 'A0123456-abcdef'
const BEARER = 'Bea' + 'rer ' + HEX8.repeat(3)
const JWT = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiIxMjM0In0', 'c2lnbmF0dXJl'].join('.')
const APP_ID = 'cli_' + HEX8.repeat(2)
const OPEN_ID = 'ou_' + HEX8.repeat(3)
const MSG_ID = 'om_' + HEX8.repeat(3)
const CHAT_ID = 'oc_' + HEX8.repeat(4)
const UNION_ID = 'on_' + HEX8.repeat(4)
const EMAIL = 'zhang.san+x@example.com'
const PHONE = '13812345678'
const NAME = '张三丰测试'
const PROFILE = { privacy: { blocklist: [NAME, 'Fake Name'] } }

test('exports: text / detect / PATTERNS / blocklistPatterns', () => {
  assert.deepEqual(Object.keys(redact).sort(), ['PATTERNS', 'blocklistPatterns', 'detect', 'text'])
  assert.deepEqual(redact.PATTERNS.map(([kind]) => kind), [
    'slack_xoxb', 'slack_xapp', 'bearer', 'jwt', 'secret_kv',
    'lark_app_id', 'lark_open_id', 'lark_msg_id', 'lark_chat_id', 'lark_union_id', 'email', 'phone_cn',
  ])
  assert.ok(redact.PATTERNS.every(([, re]) => re instanceof RegExp && re.global))
})

test('built-in patterns: each kind is replaced by <redacted:kind>', () => {
  const cases = [
    [SLACK_BOT, '<redacted:slack_xoxb>'],
    ...['a', 'c', 'e', 'o', 'p', 'r', 's'].map(t => ['xox' + t + '-123456-abcdef', '<redacted:slack_xoxb>']),
    [SLACK_APP, '<redacted:slack_xapp>'],
    ['Authorization: ' + BEARER, 'Authorization: <redacted:bearer>'],
    [BEARER.toLowerCase(), '<redacted:bearer>'],
    [JWT, '<redacted:jwt>'],
    [APP_ID, '<redacted:lark_app_id>'],
    [OPEN_ID, '<redacted:lark_open_id>'],
    [MSG_ID, '<redacted:lark_msg_id>'],
    [CHAT_ID, '<redacted:lark_chat_id>'],
    [UNION_ID, '<redacted:lark_union_id>'],
    ['union_id=' + UNION_ID + ' chat=' + CHAT_ID, 'union_id=<redacted:lark_union_id> chat=<redacted:lark_chat_id>'],
    ['mail ' + EMAIL + ' now', 'mail <redacted:email> now'],
    ['zhang.san@example.com.cn', '<redacted:email>'],
    ['电话 ' + PHONE + ' 。', '电话 <redacted:phone_cn> 。'],
    ['+86 ' + PHONE, '+86 <redacted:phone_cn>'],
  ]
  for (const [input, expected] of cases) assert.equal(redact.text(input), expected, input)
})

test('secret_kv: keeps key name, normalises separator and quotes', () => {
  assert.equal(redact.text(K_APP + '=' + SECRET_VAL), K_APP + '=<redacted:secret_kv>')
  assert.equal(redact.text(K_API + ': "' + SECRET_VAL + '"'), K_API + '=<redacted:secret_kv>')
  assert.equal(redact.text('client_' + "secret = '" + SECRET_VAL + "'"), 'client_secret=<redacted:secret_kv>')
  assert.equal(redact.text(K_APP.toUpperCase() + '=' + SECRET_VAL), K_APP.toUpperCase() + '=<redacted:secret_kv>')
  // 更具体的 pattern 先命中：value 是 slack token 时保留原 key
  assert.equal(redact.text('access_' + 'token=' + SLACK_BOT), 'access_token=<redacted:slack_xoxb>')
})

test('secret_kv: quoted key and/or value (JSON / dict style), quotes are consumed', () => {
  const out = K_APP + '=<redacted:secret_kv>'
  assert.equal(redact.text('"' + K_APP + '": "' + SECRET_VAL + '"'), out)
  assert.equal(redact.text('"' + K_APP + '" : ' + SECRET_VAL), out)
  assert.equal(redact.text('"' + K_APP + '=' + SECRET_VAL + '"'), out)
  assert.equal(redact.text("'" + K_API + "':'" + SECRET_VAL + "'"), K_API + '=<redacted:secret_kv>')
  assert.equal(redact.text('{"x": 1, "' + K_APP + '": "' + SECRET_VAL + '", "y": 2}'), '{"x": 1, ' + out + ', "y": 2}')
  // key 有前缀时开头的引号留在原地（仅观感问题）
  assert.equal(redact.text('"my_' + K_APP + '": "' + SECRET_VAL + '"'), '"my_' + out)
  // 引号形态不放宽 value 规则：短值 / 不在 key 列表的照旧不动
  for (const s of ['"pass' + 'word": "short"', '"secret": "x"', '"token": "' + SECRET_VAL + '"']) assert.equal(redact.text(s), s, s)
})

test('near-misses are left untouched', () => {
  const untouched = [
    'hello world, the token bucket and password policy',
    'ou_xxxxxxxxxxxx', 'cli_xxxxxxxxxxxxxxxx', 'om_xxxxxxxxxxxx', 'oc_xxxxxxxxxxxx', 'on_xxxxxxxxxxxx', // 占位符
    'ou_' + HEX8.repeat(3).slice(0, 19), // open_id 需 20+ 位
    'oc_' + HEX8.repeat(3).slice(0, 19), 'on_' + HEX8.repeat(3).slice(0, 19), // chat / union id 同阈值
    'on_message_received_handler', 'on_click', 'function on_ready() {}', 'oc_status', // 普通 snake_case 标识符
    'on_connection_state_changed_callback',
    'session_a1b2c3d4-e5f6-7890-abcd-ef1234567890', // uuid 被 - 打断
    'xox' + 'z-' + '123456-abcdef', // 不在前缀集合
    'xox' + 's-' + 'abc',
    'cli_' + HEX8.repeat(2).slice(0, 13), // app id 需 14+ 位 hex
    'xox' + 'b-' + 'abcde', // 后缀不足 6 位
    'Bea' + 'rer short',
    'pass' + 'word=hunter2', // value 不足 12 位
    'lodash@4.17.21 and @slack/web-api@7.0.0', // 包名@版本 不是邮箱
    PHONE + '9', // 12 位数字
    '12012345678', // 第二位不在 3-9
    '1700000000000', // 毫秒时间戳
    '138-1234-5678',
  ]
  for (const s of untouched) assert.equal(redact.text(s, PROFILE), s, s)
})

test('known gaps pinned as-is (see report; flip these when the gaps are fixed)', () => {
  const leaks = [
    'cli_' + HEX8.toUpperCase().repeat(2), // 仅小写 hex
    '\\"' + K_APP + '\\": \\"' + SECRET_VAL + '\\"', // 转义引号（JSON 套 JSON）仍挡住匹配
    'token=' + SECRET_VAL, // 裸 token= 不在 key 列表
    'write to zhang.san@example.com.', // 句末句号挡住邮箱
    '+86' + PHONE, // 前面紧贴数字
  ]
  for (const s of leaks) assert.equal(redact.text(s), s, s)
  // Bearer 值含 base64 的 / + = 时只吃掉前半段
  assert.equal(redact.text(BEARER + '/tail+part=='), '<redacted:bearer>/tail+part==')
  // 20+ 位全 x 占位符照样被替换（过度脱敏，无害）
  assert.equal(redact.text('ou_' + 'x'.repeat(32)), '<redacted:lark_open_id>')
  // oc_/on_ 有左边界 + 要求尾段含数字：占位符、-on_/-oc_ 结尾的词、camelCase 标识符都原样通过
  for (const s of ['oc_' + 'x'.repeat(32), 'on_' + 'x'.repeat(32), 'session_' + HEX8.repeat(3), 'doc_' + HEX8.repeat(3),
    'version_' + HEX8.repeat(3), 'on_' + 'messageReceivedHandlerCallback', 'on_' + 'internationalization']) {
    assert.equal(redact.text(s), s, s)
  }
  // 代价：ID 紧贴字母数字时不命中（如 JSON 转义换行后直接跟 ID）
  assert.equal(redact.text('\\n' + CHAT_ID), '\\n' + CHAT_ID)
  // 其它分隔符后照常命中
  for (const pre of ['=', ':', '"', ' ', '/', '(', '中']) assert.equal(redact.text(pre + CHAT_ID), pre + '<redacted:lark_chat_id>', pre)
  // 普通英文句子里的 "secret: <长单词>" 也会命中
  assert.equal(redact.text('secret: internationalization'), 'secret=<redacted:secret_kv>')
})

test('blocklist: default and custom replacement', () => {
  assert.equal(redact.text(NAME + ' 说了算，' + NAME, PROFILE), '<同事> 说了算，<同事>')
  const custom = { privacy: { blocklist: [NAME], blocklist_replace: '[人]' } }
  assert.equal(redact.text('找 ' + NAME, custom), '找 [人]')
  // 空串 replace 回落缺省；$& 不被当作替换模式解释
  assert.equal(redact.text(NAME, { privacy: { blocklist: [NAME], blocklist_replace: '' } }), '<同事>')
  assert.equal(redact.text(NAME, { privacy: { blocklist: [NAME], blocklist_replace: '$&!' } }), '$&!')
})

test('blocklist: case-sensitive, regex-escaped, bad entries ignored', () => {
  assert.equal(redact.text('Fake Name / fake name', PROFILE), '<同事> / fake name')
  assert.equal(redact.text('a.b 和 axb', { privacy: { blocklist: ['a.b'] } }), '<同事> 和 axb')
  const messy = { privacy: { blocklist: ['a', '  ', 42, null, NAME] } }
  assert.deepEqual(redact.blocklistPatterns(messy).map(([kind, , name]) => [kind, name]), [['real_name', NAME]])
  assert.equal(redact.text('a 42 ' + NAME, messy), 'a 42 <同事>')
  for (const p of [undefined, null, {}, { privacy: {} }, { privacy: { blocklist: null } }]) {
    assert.deepEqual(redact.blocklistPatterns(p), [])
    assert.equal(redact.text(NAME, p), NAME)
  }
})

test('blocklist: malformed values never throw', () => {
  // 非空字符串当单条；其余非数组一律当空
  const asString = { privacy: { blocklist: NAME } }
  assert.equal(redact.text('找 ' + NAME, asString), '找 <同事>')
  assert.deepEqual(redact.detect(NAME, asString).hits, [{ kind: 'real_name', sample: NAME, count: 1 }])
  assert.equal(redact.blocklistPatterns(asString).length, 1)
  const bad = ['', 'a', 42, true, { 0: NAME, length: 1 }, () => NAME].map(blocklist => ({ privacy: { blocklist } }))
  for (const p of [...bad, 'str', 42, true, [], { privacy: 'str' }, { privacy: 42 }, { privacy: [] }]) {
    assert.deepEqual(redact.blocklistPatterns(p), [])
    assert.equal(redact.text(NAME + ' ' + PHONE, p), NAME + ' <redacted:phone_cn>')
    assert.deepEqual(redact.detect(NAME, p), { hits: [], cleanText: NAME })
  }
  // 数组里混入嵌套数组 / 对象不影响其余条目
  assert.equal(redact.text(NAME, { privacy: { blocklist: [[NAME], { a: 1 }, NAME] } }), '<同事>')
})

test('empty / non-string input is returned as-is', () => {
  for (const v of ['', undefined, null, 0, 42]) {
    assert.equal(redact.text(v, PROFILE), v)
    assert.deepEqual(redact.detect(v, PROFILE), { hits: [], cleanText: v })
  }
  const obj = { a: 1 }
  assert.equal(redact.text(obj), obj)
})

test('multiple secrets in one string, across lines', () => {
  const input = [NAME + ' <' + EMAIL + '> ' + PHONE, OPEN_ID + ' ' + OPEN_ID, K_APP + '=' + SECRET_VAL + ' ' + SLACK_BOT].join('\n')
  const expected = [
    '<同事> <<redacted:email>> <redacted:phone_cn>',
    '<redacted:lark_open_id> <redacted:lark_open_id>',
    K_APP + '=<redacted:secret_kv> <redacted:slack_xoxb>',
  ].join('\n')
  assert.equal(redact.text(input, PROFILE), expected)
  // g flag 正则不残留 lastIndex：连续调用结果一致
  assert.equal(redact.text(input, PROFILE), expected)
})

test('idempotent: redacting twice equals redacting once', () => {
  const inputs = [SLACK_BOT, SLACK_APP, BEARER, JWT, K_APP + '=' + SECRET_VAL, K_API + ': "' + SECRET_VAL + '"',
    APP_ID, OPEN_ID, MSG_ID, CHAT_ID, UNION_ID, EMAIL, PHONE, NAME, 'plain text', BEARER + '/tail+part==',
    '{"' + K_APP + '": "' + SECRET_VAL + '"}', "'" + K_API + "':'" + SECRET_VAL + "'", '"my_' + K_APP + '": "' + SECRET_VAL + '"',
    'xox' + 's-' + '123456-abcdef', 'session_' + HEX8.repeat(3)]
  inputs.push(inputs.join(' | '))
  for (const s of inputs) {
    const once = redact.text(s, PROFILE)
    assert.equal(redact.text(once, PROFILE), once, s)
  }
})

test('detect: hits in pattern order with 16-char sample and count', () => {
  const r = redact.detect(OPEN_ID + ' ' + OPEN_ID + ' ' + EMAIL + ' ' + NAME, PROFILE)
  assert.deepEqual(r.hits, [
    { kind: 'lark_open_id', sample: OPEN_ID.slice(0, 16), count: 2 },
    { kind: 'email', sample: EMAIL.slice(0, 16), count: 1 },
    { kind: 'real_name', sample: NAME, count: 1 },
  ])
  assert.equal(r.cleanText, '<redacted:lark_open_id> <redacted:lark_open_id> <redacted:email> <同事>')
  assert.deepEqual(redact.detect('clean text', PROFILE), { hits: [], cleanText: 'clean text' })
})

test('CLI: scrub / detect / exit codes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-redact-'))
  const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], { input, encoding: 'utf8' })
  try {
    fs.mkdirSync(path.join(tmp, '.cc-bot', 'profiles'), { recursive: true })
    fs.writeFileSync(path.join(tmp, '.cc-bot', 'profiles', 'active.json'),
      JSON.stringify({ privacy: { blocklist: [NAME], blocklist_replace: '[人]' } }))

    let r = run(['scrub', '--project', tmp, '--text', NAME + ' ' + PHONE])
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '[人] <redacted:phone_cn>') // scrub 不补换行

    r = run(['detect', '--project', tmp, '--stdin'], NAME + ' ' + EMAIL)
    assert.equal(r.status, 0)
    assert.deepEqual(JSON.parse(r.stdout), {
      hits: [{ kind: 'email', sample: EMAIL.slice(0, 16), count: 1 }, { kind: 'real_name', sample: NAME, count: 1 }],
      cleanText: '[人] <redacted:email>',
    })

    // profile 缺失：内置规则照常工作，blocklist 不生效
    r = run(['scrub', '--project', path.join(tmp, 'missing'), '--text', NAME + ' ' + PHONE])
    assert.equal(r.status, 0)
    assert.equal(r.stdout, NAME + ' <redacted:phone_cn>')

    r = run(['scrub', '--project', tmp])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /no input/)

    r = run(['bogus', '--project', tmp, '--text', 'x'])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /unknown subcommand: bogus/)

    r = run(['--help'])
    assert.equal(r.status, 0)
    assert.match(r.stdout, /^Usage:/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
