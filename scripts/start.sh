#!/usr/bin/env bash
# 落笔成章 — 本地/单机一键构建并启动脚本（默认绑定 127.0.0.1，禁止输出凭据明文）
set -euo pipefail
umask 077

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

NODE_RAW="$(node -v 2>/dev/null || true)"
NODE_CLEAN="${NODE_RAW#v}"
IFS='.' read -r NODE_MAJOR NODE_MINOR _ <<< "$NODE_CLEAN"
NODE_MAJOR="${NODE_MAJOR:-0}"
NODE_MINOR="${NODE_MINOR:-0}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ && "$NODE_MINOR" =~ ^[0-9]+$ ]] || [[ "$NODE_MAJOR" -lt 22 ]] || [[ "$NODE_MAJOR" -eq 22 && "$NODE_MINOR" -lt 12 ]]; then
  echo "[落笔成章] 错误：需要 Node.js >= 22.12.0，当前版本：${NODE_RAW:-未安装}" >&2
  exit 1
fi

ENV_FILE="$ROOT_DIR/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  APP_SECRET="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  INIT_PWD="$(node -e "console.log(require('node:crypto').randomBytes(12).toString('base64url'))")"
  TMP_ENV="$(mktemp "${ROOT_DIR}/.env.tmp.XXXXXX")"
  chmod 600 "$TMP_ENV"
  cat > "$TMP_ENV" <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=3080
DATA_DIR=${ROOT_DIR}/data
APP_SECRET=${APP_SECRET}
INIT_ADMIN_USERNAME=admin
INIT_ADMIN_PASSWORD=${INIT_PWD}
INIT_ADMIN_DISPLAY_NAME=系统管理员
TRUST_PROXY=false
MEMORY_JOB_CONCURRENCY=1
EOF
  mv -f "$TMP_ENV" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "[落笔成章] 首次运行已自动生成安全配置 .env（权限 600）。首次登录管理员账号与随机初始口令请直接查看本机 .env 文件，登录后请及时改密。"
else
  chmod 600 "$ENV_FILE"
fi

# 使用 Node 按行解析 .env 并导出，安全支持含空格路径，避免 Bash source 拆词或执行任意代码
eval "$(node -e '
  const fs = require("node:fs");
  const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
  const env = {};
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    let v = line.slice(eq + 1);
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) {
      v = v.slice(1, -1);
    }
    env[k] = v;
  }
  const shQuote = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
  for (const [k, v] of Object.entries(env)) {
    process.stdout.write(`export ${k}=${shQuote(v)}\n`);
  }
' "$ENV_FILE")"

export NODE_ENV="${NODE_ENV:-production}"
export HOST="${HOST:-127.0.0.1}"
export PORT="${PORT:-3080}"
export DATA_DIR="${DATA_DIR:-$ROOT_DIR/data}"

echo "[落笔成章] 检查并构建前后端产物..."
pnpm build

echo "[落笔成章] 正在启动服务：http://${HOST}:${PORT}"
echo "[落笔成章] 数据目录：${DATA_DIR}"

exec node "$ROOT_DIR/server/dist/index.js"
