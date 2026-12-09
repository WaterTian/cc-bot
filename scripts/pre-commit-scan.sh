#!/usr/bin/env bash
# cc-bot pre-commit 隐私扫描 —— 阻止敏感信息入仓
#
# 安装方式（在 cc-bot 仓库根目录跑一次）:
#   git config core.hooksPath scripts/hooks
#   mkdir -p scripts/hooks
#   ln -sf ../pre-commit-scan.sh scripts/hooks/pre-commit
# Windows Git Bash 不支持 symlink，改为复制:
#   cp scripts/pre-commit-scan.sh scripts/hooks/pre-commit
#
# 手动跳过（确需提交已脱敏的 demo 数据）:
#   git commit --no-verify ...
#
# 规则:
#   1. 飞书真实 ID 形态（cli_ / ou_ / oc_ / om_ / on_ 后接 ≥14 位字母数字，有左边界且尾段含数字）— 占位符 cli_xxxxxxxxxxxx 等不拦
#   2. scripts/blocklist.txt 列出的真名 —— 一行一个，# 开头为注释（blocklist.txt 本身 gitignore，不进库）
#   3. app_secret / api_key / bearer token 等常见 secret 字符串
#   4. Slack token（xoxb- / xapp- / xoxp- / xoxa- 等），见 https://api.slack.com/authentication/token-types

set -e

REPO=$(git rev-parse --show-toplevel)
cd "$REPO"

DIFF=$(git diff --cached --no-color --diff-filter=AM)
# --diff-filter=AM: 只检查新增(A)和修改(M)，删除行不检查
# 只看 + 行（新增内容），不看 - 行（删除的旧内容不重要）
ADDED=$(echo "$DIFF" | grep -E '^\+[^+]' || true)

FAIL=0

# 规则 1: 飞书真实 ID
# 与 runtime/redact.js 对齐：真实 ID 不只是小写 hex（om_x1... / on_ union id / 大写），占位符（全 x）放行。
# 只认「ID 形态」以压误报（LC_ALL=C 按字节匹配，不受文件编码影响）：
#   - 左边界：前一个字符不是字母数字 —— session_xxx / function_xxx 这类以 on_ / oc_ 结尾的词不算。
#     先把 \n \t \r 转义和 %XX URL 编码换成空格，真 ID 紧贴在它们后面也照样拦
#   - 尾段至少含一位数字 —— 真实 ID 是 hex / 混合串；on_camelCaseName、ou_yyyy… 这类纯字母不算
LARK_ID_HITS=$(echo "$ADDED" | LC_ALL=C sed -E 's/\\[ntr]|%[0-9A-Fa-f]{2}/ /g' | LC_ALL=C grep -oE '(^|[^0-9A-Za-z])(cli|ou|oc|om|on)_[0-9A-Za-z]{14,}' | LC_ALL=C grep -oE '(cli|ou|oc|om|on)_[0-9A-Za-z]{14,}$' || true)
LARK_ID_REAL=$(echo "$LARK_ID_HITS" | LC_ALL=C grep -E '_[0-9A-Za-z]*[0-9]' | LC_ALL=C grep -vE '_[xX]{14,}$' || true)
if [ -n "$LARK_ID_REAL" ]; then
  echo "❌ pre-commit 阻止：检测到疑似真实飞书 ID"
  echo "$LARK_ID_REAL" | sort -u | head -5 | sed 's/^/     /'
  echo "   → 请改为占位符（cli_xxxxxxxxxxxx / ou_xxxxxxxxxxxx 等）"
  FAIL=1
fi

# 规则 2: 真名黑名单（scripts/blocklist.txt，本地文件）
if [ -f scripts/blocklist.txt ]; then
  while IFS= read -r NAME || [ -n "$NAME" ]; do
    [ -z "$NAME" ] && continue
    case "$NAME" in \#*) continue ;; esac
    if echo "$ADDED" | grep -F -- "$NAME" >/dev/null 2>&1; then
      echo "❌ pre-commit 阻止：检测到真名「$NAME」（scripts/blocklist.txt）"
      FAIL=1
    fi
  done < scripts/blocklist.txt
fi

# 规则 3: 常见 secret
SECRET_HITS=$(echo "$ADDED" | grep -iE 'app[_-]?secret\s*[=:]\s*["'"'"']?[a-z0-9]{16,}|api[_-]?key\s*[=:]\s*["'"'"']?[a-z0-9]{20,}|bearer\s+[a-z0-9_.-]{20,}' || true)
if [ -n "$SECRET_HITS" ]; then
  echo "❌ pre-commit 阻止：疑似 secret / api_key / bearer token"
  echo "$SECRET_HITS" | head -3 | sed 's/^/     /'
  FAIL=1
fi

# 规则 4: Slack token（xoxb- Bot / xapp- App-Level / xoxp- User / 等）
# 匹配 token 前缀 + 至少 10 个 alnum/-/_/. — 占位符 xoxb-... / xapp-... 等不拦
SLACK_TOKEN_HITS=$(echo "$ADDED" | grep -oE 'x(ox[abeprs]|app)-[A-Za-z0-9._-]{10,}' || true)
SLACK_TOKEN_REAL=$(echo "$SLACK_TOKEN_HITS" | grep -vE '\.\.\.|XXXXX|placeholder' || true)
if [ -n "$SLACK_TOKEN_REAL" ]; then
  echo "❌ pre-commit 阻止：检测到疑似 Slack token"
  echo "$SLACK_TOKEN_REAL" | sort -u | head -5 | sed 's/^/     /'
  echo "   → token 应仅在 .cc-bot/ 下的 active.json / secrets.json（gitignore 内）；占位符请用 xoxb-... / xapp-..."
  FAIL=1
fi

if [ $FAIL -eq 1 ]; then
  echo ""
  echo "确认内容已脱敏后可用 git commit --no-verify 绕过（谨慎）"
  exit 1
fi

exit 0
