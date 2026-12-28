#!/usr/bin/env bash
# 落笔成章 — 内网 Linux 双槽位（A/B）不停机平滑发布与 systemd --user 托管脚本
# 用法：./scripts/deploy-linux.sh [选项] [对外端口] [数据目录]
# 选项：
#   --skip-build         跳过 pnpm install/build，直接使用已同步的 dist 产物发布
#   --migrate-legacy     首次从旧单服务 luobi-chengzhang.service 迁移至双槽位模式（需维护窗口）
#   --reload-gateway     维护窗口升级版本化常驻切换网关（已有活跃槽位时默认复用该活跃快照，不重构建、不重切应用槽）
#   --allow-reconfigure  允许修改已运行部署的对外端口或数据目录（默认拒绝以防误操作）
set -euo pipefail
umask 077

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LEGACY_SINGLE_SERVICE="luobi-chengzhang"
GATEWAY_SERVICE="luobi-chengzhang-gateway"
SLOT_TEMPLATE_SERVICE="luobi-chengzhang@"
ENV_FILE="${LUOBI_ENV_FILE:-$ROOT_DIR/.env}"
LOCK_FILE="$ROOT_DIR/.deploy.lock"

SKIP_BUILD=0
MIGRATE_LEGACY=0
RELOAD_GATEWAY=0
ALLOW_RECONFIGURE=0
POSITIONAL=()

for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    --migrate-legacy) MIGRATE_LEGACY=1 ;;
    --reload-gateway) RELOAD_GATEWAY=1 ;;
    --allow-reconfigure) ALLOW_RECONFIGURE=1 ;;
    -h|--help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *) POSITIONAL+=("$arg") ;;
  esac
done

ARG_PORT="${POSITIONAL[0]:-}"
ARG_DATA_DIR="${POSITIONAL[1]:-}"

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

# 1. 内核级跨进程独占发布锁（Linux 优先使用 flock，无 flock 时以 O_CREAT|O_EXCL 原子创建锁文件兜底）
LOCK_FALLBACK_OWNED=0
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "[落笔成章] 错误：已有另一发布进程正在执行，请等待其完成后重试。" >&2
    exit 1
  fi
else
  if ! node -e '
    const fs = require("node:fs");
    const lockPath = process.argv[1];
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, String(process.ppid) + "\n");
      fs.closeSync(fd);
    } catch {
      process.exit(1);
    }
  ' "$LOCK_FILE" 2>/dev/null; then
    echo "[落笔成章] 错误：已有另一发布进程正在执行（锁文件 ${LOCK_FILE} 已存在），请等待其完成后重试。" >&2
    exit 1
  fi
  LOCK_FALLBACK_OWNED=1
fi

# 统一退出与失败回滚状态机：任何命令因 set -e 失败或探活/护栏验收失败都会自动触发完整回滚
DEPLOY_TOUCHED_STATE=0
DEPLOY_COMMITTED=0
ROLLBACK_FAILED=0
LEGACY_WAS_STOPPED=0
GW_HAD_UNIT=0
GW_RESTARTED=0
GATEWAY_ONLY_UPGRADE=0
BACKUP_UPSTREAM=""
BACKUP_SLOT_ENV=""
BACKUP_SLOT_UNIT=""
BACKUP_GW_UNIT=""
BACKUP_GW_ENV=""
UPSTREAM_FILE=""
SLOT_ENV_FILE=""
SLOT_UNIT_FILE=""
GATEWAY_UNIT_FILE=""
ACTIVE_GATEWAY_ENV=""
PREV_GATEWAY_ENV=""
TARGET_SLOT=""
OLD_BUILD_ID=""
EXISTING_GW_BUILD_ID=""
ROLLBACK_GW_ENTRY=""
ROLLBACK_GW_HASH=""
HEALTH_HOST="127.0.0.1"
EFF_PORT="3080"

is_unit_stopped() {
  local unit="$1"
  local state pid
  state="$(systemctl --user show -p ActiveState --value "$unit" 2>/dev/null || echo "inactive")"
  pid="$(systemctl --user show -p MainPID --value "$unit" 2>/dev/null || echo "0")"
  [[ ("$state" == "inactive" || "$state" == "failed" || -z "$state") && ("$pid" == "0" || -z "$pid") ]]
}

wait_unit_stopped() {
  local unit="$1"
  local max_sec="${2:-30}"
  local i
  for i in $(seq 1 "$max_sec"); do
    if is_unit_stopped "$unit"; then
      return 0
    fi
    sleep 1
  done
  is_unit_stopped "$unit"
}

# 读取 systemd 单元当前 MainPID 对应的实际 Node 入口脚本路径与磁盘 SHA-256
read_unit_node_entry() {
  local unit="$1"
  local pid
  pid="$(systemctl --user show -p MainPID --value "$unit" 2>/dev/null || echo "0")"
  if [[ -z "$pid" || "$pid" == "0" || ! -r "/proc/${pid}/cmdline" ]]; then
    return 0
  fi
  node -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    const pid = process.argv[1];
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
      const args = raw.toString("utf8").split("\0").filter(Boolean);
      const entry = args.find((a, idx) => idx > 0 && a.endsWith(".js")) || args[1] || "";
      let hash = "";
      if (entry && fs.existsSync(entry)) {
        hash = crypto.createHash("sha256").update(fs.readFileSync(entry)).digest("hex");
      }
      process.stdout.write(JSON.stringify({ pid: Number(pid), entry, hash, cmdline: args.join(" ") }));
    } catch {}
  ' "$pid" 2>/dev/null || true
}

write_gateway_env_file() {
  local dest="$1"
  local entry="$2"
  local build_id="$3"
  local sha="$4"
  local tmp
  tmp="$(mktemp "${dest}.tmp.XXXXXX")"
  chmod 600 "$tmp"
  node -e '
    const fs = require("node:fs");
    const [tmpPath, entry, buildId, sha] = process.argv.slice(1);
    const fmt = (v) => /[\s#"\x27]/.test(v) ? JSON.stringify(v) : v;
    const lines = [
      `GATEWAY_ENTRY=${fmt(entry)}`,
      `GATEWAY_BUILD_ID=${fmt(buildId)}`,
      `GATEWAY_SHA256=${fmt(sha)}`,
      `UPDATED_AT=${new Date().toISOString()}`,
    ];
    fs.writeFileSync(tmpPath, lines.join("\n") + "\n", { mode: 0o600 });
  ' "$tmp" "$entry" "$build_id" "$sha"
  mv -f "$tmp" "$dest"
  chmod 600 "$dest"
}

# 检测 cgroup v2 及当前用户 slice 是否已委派 memory 控制器与 swap accounting
detect_cgroup_memory_support() {
  local app_cg user_cg cg_eval_out
  app_cg="$(systemctl --user show -p ControlGroup --value app.slice 2>/dev/null || true)"
  user_cg="$(systemctl --user show -p ControlGroup --value user.slice 2>/dev/null || true)"
  cg_eval_out="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [appCg, userCg] = process.argv.slice(1);
    const shQuote = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";

    let v2 = false;
    let memDelegated = false;
    let swapSupported = false;
    let detail = "未检测到 cgroup v2";

    if (fs.existsSync("/sys/fs/cgroup/cgroup.controllers")) {
      v2 = true;
      const candidates = [];
      for (const rel of [appCg, userCg]) {
        if (rel && rel.startsWith("/")) {
          candidates.push(path.join("/sys/fs/cgroup", rel));
        }
      }
      try {
        const selfCg = fs.readFileSync("/proc/self/cgroup", "utf8");
        const m = /^0::(.+)$/m.exec(selfCg);
        if (m && m[1]) {
          let cur = path.join("/sys/fs/cgroup", m[1].trim());
          candidates.push(cur);
          while (cur && cur !== "/sys/fs/cgroup" && cur !== "/") {
            if (/user@\d+\.service$/.test(cur)) {
              candidates.push(cur);
              break;
            }
            cur = path.dirname(cur);
          }
        }
      } catch {}

      const seen = new Set();
      for (const dir of candidates) {
        if (!dir || seen.has(dir)) continue;
        seen.add(dir);
        const ctrlFile = path.join(dir, "cgroup.controllers");
        if (!fs.existsSync(ctrlFile)) continue;
        try {
          const ctrls = fs.readFileSync(ctrlFile, "utf8").trim().split(/\s+/);
          if (ctrls.includes("memory")) {
            memDelegated = true;
            detail = `cgroup v2 memory 控制器已委派 (${dir})`;
            let probe = dir;
            while (probe && probe.startsWith("/sys/fs/cgroup")) {
              if (fs.existsSync(path.join(probe, "memory.swap.max"))) {
                swapSupported = true;
                break;
              }
              if (probe === "/sys/fs/cgroup") break;
              probe = path.dirname(probe);
            }
            break;
          }
        } catch {}
      }
      if (!memDelegated) {
        detail = "cgroup v2 已启用但当前用户 slice 尚未委派 memory 控制器";
      }
    }

    process.stdout.write(`CGROUP_V2=${v2 ? 1 : 0}\n`);
    process.stdout.write(`CGROUP_MEMORY_DELEGATED=${memDelegated ? 1 : 0}\n`);
    process.stdout.write(`CGROUP_SWAP_SUPPORTED=${swapSupported ? 1 : 0}\n`);
    process.stdout.write(`CGROUP_DETECT_DETAIL=${shQuote(detail)}\n`);
  ' "$app_cg" "$user_cg")" || {
    echo "[落笔成章] 错误：探测 cgroup v2 状态失败。" >&2
    exit 1
  }
  eval "$cg_eval_out"
}

# 确认本机具备监听队列 Send-Q 测量手段（优先 ss，兜底只读 Linux /proc/net/tcp{,6}）
assert_backlog_probe_available() {
  if command -v ss >/dev/null 2>&1; then
    return 0
  fi
  if [[ -r /proc/net/tcp || -r /proc/net/tcp6 ]]; then
    return 0
  fi
  echo "[落笔成章] 错误：本机既未安装 ss 命令，也无法读取 /proc/net/tcp{,6}，无法实测监听队列 Send-Q；为防止跳过护栏验收已中止。" >&2
  return 1
}

# 实读并严格断言运行中进程的 MainPID、监听队列 Send-Q、NOFILE 与 cgroup v2 有效祖先上限
# 返回非零表示护栏验收失败（提交前触发自动回滚）
verify_service_guardrails() {
  local unit="$1"
  local port="$2"
  local label="$3"
  local min_backlog="$4"
  local exp_high_bytes="$5"
  local exp_max_bytes="$6"
  local exp_swap_zero="$7"
  local pid active_state sd_show has_ss ss_out

  active_state="$(systemctl --user show -p ActiveState --value "$unit" 2>/dev/null || echo "inactive")"
  pid="$(systemctl --user show -p MainPID --value "$unit" 2>/dev/null || echo "0")"
  sd_show="$(systemctl --user show -p ActiveState -p MemoryHigh -p MemoryMax -p MemorySwapMax -p TasksMax -p LimitNOFILE "$unit" 2>/dev/null || true)"
  has_ss=0
  ss_out=""
  if command -v ss >/dev/null 2>&1; then
    has_ss=1
    ss_out="$(ss -ltn "( sport = :${port} )" 2>/dev/null || true)"
  fi

  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [
      unit,
      port,
      label,
      activeState,
      pidRaw,
      sdShow,
      hasSsRaw,
      ssOut,
      minBacklogRaw,
      expHighRaw,
      expMaxRaw,
      expSwapZeroRaw,
      cgDelegatedRaw,
      cgSwapRaw,
    ] = process.argv.slice(1);

    const pid = Number(pidRaw || 0);
    const hasSs = hasSsRaw === "1";
    const minBacklog = Number(minBacklogRaw || 0);
    const expHigh = Number(expHighRaw || 0);
    const expMax = Number(expMaxRaw || 0);
    const expSwapZero = expSwapZeroRaw === "1";
    const cgDelegated = cgDelegatedRaw === "1";
    const cgSwap = cgSwapRaw === "1";

    const errors = [];
    const notes = [];

    if (activeState !== "active" || !Number.isInteger(pid) || pid <= 0) {
      console.error(`[落笔成章] 护栏验收失败（${label} / ${unit}）：ActiveState=${activeState} MainPID=${pid}`);
      process.exit(1);
    }

    const readTrim = (p) => {
      try { return fs.readFileSync(p, "utf8").trim(); } catch { return null; }
    };
    const fmtBytes = (val) => {
      if (val === null || val === undefined) return "N/A";
      if (val === "max") return "max";
      const n = Number(val);
      if (!Number.isFinite(n)) return String(val);
      if (n === 0) return "0";
      if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)}GiB`;
      if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}MiB`;
      return `${n}B`;
    };
    const minLimit = (cur, next) => {
      if (next === null || next === undefined || next === "max") return cur;
      const n = Number(next);
      if (!Number.isFinite(n)) return cur;
      if (cur === null || cur === "max") return n;
      return Math.min(cur, n);
    };

    // 1. 解析命令行
    let cmdEntry = "未知";
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      cmdEntry = args.find((a, i) => i > 0 && a.endsWith(".js")) || args.join(" ");
    } catch {
      errors.push(`无法读取 /proc/${pid}/cmdline`);
    }

    // 2. 校验 NOFILE（软上限 >= 65536）
    let nofileStr = "N/A";
    const limitsRaw = readTrim(`/proc/${pid}/limits`) || "";
    const nfMatch = /^Max open files\s+(\S+)\s+(\S+)/m.exec(limitsRaw);
    if (nfMatch) {
      nofileStr = `${nfMatch[1]}/${nfMatch[2]}`;
      const soft = nfMatch[1] === "unlimited" ? Infinity : Number(nfMatch[1]);
      if (!Number.isFinite(soft) && soft !== Infinity) {
        errors.push(`无法解析 Max open files (${nofileStr})`);
      } else if (soft < 65536) {
        errors.push(`Max open files 软上限 ${soft} 低于要求 65536`);
      }
    } else {
      errors.push(`无法读取 /proc/${pid}/limits 中的 Max open files`);
    }

    // 3. 校验监听队列 Send-Q（优先 ss，兜底只读 Linux /proc/net/tcp{,6}；绝不允许无实测证据跳过！）
    let sendQStr = "未检出";
    let sendQNum = null;
    let sendQSource = "";
    if (hasSs) {
      for (const line of ssOut.split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/);
        if (cols[0] === "LISTEN" && cols.length >= 4) {
          const parsed = Number(cols[2]);
          if (Number.isFinite(parsed)) {
            sendQNum = parsed;
            sendQStr = `${parsed} (ss)`;
            sendQSource = "ss";
            break;
          }
        }
      }
    }
    if (sendQNum === null) {
      // Linux /proc/net/tcp & tcp6 兜底：st=0A(TCP_LISTEN) 行的 tx_queue:rx_queue 中 rx_queue 即内核 sk_max_ack_backlog（Send-Q）
      const targetPortNum = Number(port);
      for (const procTcp of ["/proc/net/tcp", "/proc/net/tcp6"]) {
        const raw = readTrim(procTcp);
        if (!raw) continue;
        for (const line of raw.split(/\r?\n/).slice(1)) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 5) continue;
          const localParts = cols[1].split(":");
          const stateHex = cols[3];
          if (stateHex !== "0A" || localParts.length < 2) continue;
          const listenPort = parseInt(localParts[1], 16);
          if (listenPort !== targetPortNum) continue;
          const qParts = cols[4].split(":");
          if (qParts.length === 2) {
            const maxAckBacklog = parseInt(qParts[1], 16);
            if (Number.isFinite(maxAckBacklog)) {
              sendQNum = maxAckBacklog;
              sendQStr = `${maxAckBacklog} (${procTcp})`;
              sendQSource = procTcp;
              break;
            }
          }
        }
        if (sendQNum !== null) break;
      }
    }
    if (minBacklog > 0) {
      if (sendQNum === null) {
        errors.push(`监听端口 :${port} 无法实测 LISTEN 套接字的 Send-Q（ss 与 /proc/net/tcp{,6} 均未检出，禁止无证据提交）`);
      } else if (sendQNum < minBacklog) {
        errors.push(`监听端口 :${port} Send-Q=${sendQNum}（来源 ${sendQSource}）低于要求 ${minBacklog}`);
      }
    }

    // 4. 实读 cgroup v2 与有效祖先上限
    let cgRel = "";
    const cgRaw = readTrim(`/proc/${pid}/cgroup`) || "";
    const cgMatch = /^0::(.+)$/m.exec(cgRaw);
    if (cgMatch) cgRel = cgMatch[1].trim();

    let selfHigh = "N/A", selfMax = "N/A", selfSwapMax = "N/A", selfCur = "N/A", selfEvents = "N/A";
    let effHigh = "max", effMax = "max", effSwapMax = "max";

    if (cgRel) {
      const cgDir = path.join("/sys/fs/cgroup", cgRel);
      selfHigh = readTrim(path.join(cgDir, "memory.high")) ?? "N/A";
      selfMax = readTrim(path.join(cgDir, "memory.max")) ?? "N/A";
      selfSwapMax = readTrim(path.join(cgDir, "memory.swap.max")) ?? "N/A";
      selfCur = readTrim(path.join(cgDir, "memory.current")) ?? "N/A";
      const evRaw = readTrim(path.join(cgDir, "memory.events"));
      if (evRaw) {
        const kv = Object.fromEntries(evRaw.split(/\n+/).map((l) => l.trim().split(/\s+/)));
        selfEvents = `high=${kv.high ?? 0},max=${kv.max ?? 0},oom=${kv.oom ?? 0},oom_kill=${kv.oom_kill ?? 0}`;
      }

      let curDir = cgDir;
      while (curDir && curDir.startsWith("/sys/fs/cgroup")) {
        effHigh = minLimit(effHigh, readTrim(path.join(curDir, "memory.high")));
        effMax = minLimit(effMax, readTrim(path.join(curDir, "memory.max")));
        effSwapMax = minLimit(effSwapMax, readTrim(path.join(curDir, "memory.swap.max")));
        if (curDir === "/sys/fs/cgroup") break;
        curDir = path.dirname(curDir);
      }
    }

    if (cgDelegated) {
      if (!cgRel) {
        errors.push(`已探测 cgroup v2 memory 委派，但 /proc/${pid}/cgroup 未解析到 v2 路径`);
      } else {
        if (expHigh > 0) {
          if (effHigh === "max" || !Number.isFinite(Number(effHigh)) || Number(effHigh) > expHigh) {
            errors.push(`有效 memory.high=${fmtBytes(effHigh)} 未生效（期望 <= ${fmtBytes(expHigh)}）`);
          }
        }
        if (expMax > 0) {
          if (effMax === "max" || !Number.isFinite(Number(effMax)) || Number(effMax) > expMax) {
            errors.push(`有效 memory.max=${fmtBytes(effMax)} 未生效（期望 <= ${fmtBytes(expMax)}）`);
          }
        }
        if (expSwapZero) {
          if (cgSwap) {
            if (effSwapMax === "max" || Number(effSwapMax) !== 0) {
              errors.push(`有效 memory.swap.max=${fmtBytes(effSwapMax)} 未生效（期望 0）`);
            }
          } else {
            notes.push("合法降级：内核未开启 cgroup swap accounting，跳过 memory.swap.max 校验");
          }
        }
      }
    } else {
      notes.push("合法降级：cgroup v2 未委派 memory 控制器，跳过 memory.high/max/swap.max 断言");
    }

    const sdMap = Object.fromEntries(
      sdShow.split(/\r?\n/).filter(Boolean).map((l) => {
        const idx = l.indexOf("=");
        return idx > 0 ? [l.slice(0, idx), l.slice(idx + 1)] : [l, ""];
      }),
    );

    console.log(
      `[落笔成章] 护栏验收（${label} / ${unit}，MainPID=${pid}）：\n` +
      `  工件路径：${cmdEntry}\n` +
      `  监听端口 :${port} Send-Q=${sendQStr} | MaxOpenFiles=${nofileStr} | TasksMax(systemd)=${sdMap.TasksMax || "N/A"}\n` +
      `  cgroup 实读：current=${fmtBytes(selfCur)} | high=${fmtBytes(selfHigh)}（有效祖先=${fmtBytes(effHigh)}）| max=${fmtBytes(selfMax)}（有效祖先=${fmtBytes(effMax)}）| swap.max=${fmtBytes(selfSwapMax)}（有效祖先=${fmtBytes(effSwapMax)}）\n` +
      `  memory.events：${selfEvents}` +
      (notes.length > 0 ? `\n  降级说明：${notes.join("；")}` : "")
    );

    if (errors.length > 0) {
      console.error(`[落笔成章] 护栏验收未通过（${label} / ${unit}）：\n  - ${errors.join("\n  - ")}`);
      process.exit(1);
    }
  ' \
    "$unit" \
    "$port" \
    "$label" \
    "$active_state" \
    "$pid" \
    "$sd_show" \
    "$has_ss" \
    "$ss_out" \
    "$min_backlog" \
    "$exp_high_bytes" \
    "$exp_max_bytes" \
    "$exp_swap_zero" \
    "$CGROUP_MEMORY_DELEGATED" \
    "$CGROUP_SWAP_SUPPORTED"
}

# 经真实网关执行同源写探针（POST /api/auth/login 空体应返回 400/401，绝不可返回 403 Origin 拒绝或 5xx）
verify_gateway_same_origin_write() {
  local probe_origin="$1"
  local url="http://${HEALTH_HOST}:${EFF_PORT}/api/auth/login"
  local http_code
  http_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
    -X POST \
    -H "Origin: ${probe_origin}" \
    -H "Content-Type: application/json" \
    --data '{}' \
    "$url" 2>/dev/null || echo "000")"

  if [[ "$http_code" == "400" || "$http_code" == "401" ]]; then
    echo "[落笔成章] 真实网关同源写验收通过：Origin=${probe_origin} -> POST /api/auth/login 返回 HTTP ${http_code}（未触发 403 来源拦截）"
    return 0
  fi
  echo "[落笔成章] 错误：真实网关同源写验收失败！Origin=${probe_origin} -> POST ${url} 返回 HTTP ${http_code}（期望 400/401；若为 403 说明 PUBLIC_ORIGIN 或 LUOBI_GATEWAY_ORIGINS 配置失配）" >&2
  return 1
}

rollback_restore_file() {
  local backup_src="$1"
  local dest="$2"
  local mode="${3:-}"
  if ! cp -p "$backup_src" "${dest}.rollback" 2>/dev/null; then
    echo "[落笔成章] 严重错误：回滚复制备份失败（${backup_src} -> ${dest}.rollback）！" >&2
    ROLLBACK_FAILED=1
    return 1
  fi
  if ! mv -f "${dest}.rollback" "$dest" 2>/dev/null; then
    echo "[落笔成章] 严重错误：回滚原子覆盖失败（${dest}.rollback -> ${dest}）！" >&2
    rm -f "${dest}.rollback" 2>/dev/null || true
    ROLLBACK_FAILED=1
    return 1
  fi
  if [[ -n "$mode" ]]; then
    if ! chmod "$mode" "$dest" 2>/dev/null; then
      echo "[落笔成章] 严重错误：回滚恢复文件权限失败（chmod ${mode} ${dest}）！" >&2
      ROLLBACK_FAILED=1
      return 1
    fi
  fi
  return 0
}

rollback_state() {
  set +e
  ROLLBACK_FAILED=0
  echo "[落笔成章] 检测到发布未完成，正在执行自动回滚以恢复原线上服务..." >&2

  # 1. 恢复或移除上游指针（仅在非纯网关升级时触碰 upstream 文件）
  if [[ "$GATEWAY_ONLY_UPGRADE" -ne 1 && -n "$UPSTREAM_FILE" ]]; then
    if [[ -n "$BACKUP_UPSTREAM" && -f "$BACKUP_UPSTREAM" ]]; then
      rollback_restore_file "$BACKUP_UPSTREAM" "$UPSTREAM_FILE"
    elif [[ -e "$UPSTREAM_FILE" ]]; then
      rm -f "$UPSTREAM_FILE" 2>/dev/null || ROLLBACK_FAILED=1
    fi
  fi

  # 2. 恢复原有单元定义与活跃网关快照环境文件（用已核验的旧快照工件与哈希生成恢复指针，任意文件操作失败即标 ROLLBACK_FAILED=1）
  if [[ -n "$BACKUP_SLOT_UNIT" && -f "$BACKUP_SLOT_UNIT" && -n "$SLOT_UNIT_FILE" ]]; then
    rollback_restore_file "$BACKUP_SLOT_UNIT" "$SLOT_UNIT_FILE"
  fi

  local verified_rollback_snapshot=0
  if [[ -n "$ACTIVE_GATEWAY_ENV" && -n "$ROLLBACK_GW_ENTRY" && -n "$ROLLBACK_GW_HASH" && -f "$ROLLBACK_GW_ENTRY" && "$ROLLBACK_GW_ENTRY" == *"/.releases/"* ]]; then
    local actual_rb_hash=""
    actual_rb_hash="$(node -e 'const fs=require("node:fs"),c=require("node:crypto");try{process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));}catch{}' "$ROLLBACK_GW_ENTRY" 2>/dev/null || true)"
    if [[ -n "$actual_rb_hash" && "$actual_rb_hash" == "$ROLLBACK_GW_HASH" ]]; then
      verified_rollback_snapshot=1
    else
      echo "[落笔成章] 严重错误：旧网关快照文件哈希复核失败（${ROLLBACK_GW_ENTRY} 实际=${actual_rb_hash:0:12} 期望=${ROLLBACK_GW_HASH:0:12}）！" >&2
      ROLLBACK_FAILED=1
    fi
  fi

  if [[ "$verified_rollback_snapshot" -eq 1 ]]; then
    if ! write_gateway_env_file "$ACTIVE_GATEWAY_ENV" "$ROLLBACK_GW_ENTRY" "${EXISTING_GW_BUILD_ID:-}" "$ROLLBACK_GW_HASH" 2>/dev/null; then
      echo "[落笔成章] 严重错误：回滚写入 ${ACTIVE_GATEWAY_ENV} 失败！" >&2
      ROLLBACK_FAILED=1
    fi
    if [[ -n "$BACKUP_GW_ENV" && -f "$BACKUP_GW_ENV" && -n "$BACKUP_GW_UNIT" && -f "$BACKUP_GW_UNIT" && -n "$GATEWAY_UNIT_FILE" ]]; then
      rollback_restore_file "$BACKUP_GW_UNIT" "$GATEWAY_UNIT_FILE"
    fi
  else
    if [[ -n "$BACKUP_GW_UNIT" && -f "$BACKUP_GW_UNIT" && -n "$GATEWAY_UNIT_FILE" ]]; then
      rollback_restore_file "$BACKUP_GW_UNIT" "$GATEWAY_UNIT_FILE"
    fi
    if [[ -n "$ACTIVE_GATEWAY_ENV" ]]; then
      if [[ -n "$BACKUP_GW_ENV" && -f "$BACKUP_GW_ENV" ]]; then
        rollback_restore_file "$BACKUP_GW_ENV" "$ACTIVE_GATEWAY_ENV" 600
      elif [[ -e "$ACTIVE_GATEWAY_ENV" ]]; then
        rm -f "$ACTIVE_GATEWAY_ENV" 2>/dev/null || ROLLBACK_FAILED=1
      fi
    fi
  fi
  systemctl --user daemon-reload >/dev/null 2>&1 || ROLLBACK_FAILED=1

  # 3. 首次从旧单服务迁移失败：先释放主端口，再恢复并启用旧单服务
  if [[ "$LEGACY_WAS_STOPPED" -eq 1 ]]; then
    systemctl --user stop "${GATEWAY_SERVICE}.service" >/dev/null 2>&1 || true
    systemctl --user disable "${GATEWAY_SERVICE}.service" >/dev/null 2>&1 || true
    [[ -n "$TARGET_SLOT" ]] && systemctl --user stop "${SLOT_TEMPLATE_SERVICE}${TARGET_SLOT}.service" >/dev/null 2>&1 || true
    systemctl --user enable --now "${LEGACY_SINGLE_SERVICE}.service" >/dev/null 2>&1 || ROLLBACK_FAILED=1
    local legacy_restored=0
    for _ in $(seq 1 10); do
      if OLD_OUT="$(curl -fsS --max-time 3 "http://${HEALTH_HOST}:${EFF_PORT}/api/health" 2>/dev/null)"; then
        echo "[落笔成章] 已恢复原单服务入口：${OLD_OUT}" >&2
        legacy_restored=1
        break
      fi
      sleep 1
    done
    if [[ "$legacy_restored" -ne 1 ]]; then
      echo "[落笔成章] 严重错误：回滚未能恢复原单服务健康入口！" >&2
      ROLLBACK_FAILED=1
    fi
  else
    # 常规双槽位或网关升级失败：
    # - 只要本次已发起网关启停/重启（GW_RESTARTED=1），必须真正 restart 回旧版完整快照工件，绝不退化为 reload！
    # - 仅当未触碰网关进程（GW_RESTARTED=0）时，才发 reload 通知旧网关切回原槽位。
    if [[ "$GW_HAD_UNIT" -eq 1 ]]; then
      if [[ "$GW_RESTARTED" -eq 1 ]]; then
        echo "[落笔成章] 正在执行真回滚：重启网关回到旧版完整快照工件..." >&2
        if ! systemctl --user restart "${GATEWAY_SERVICE}.service" >/dev/null 2>&1; then
          echo "[落笔成章] 严重错误：回滚重启旧网关失败！" >&2
          ROLLBACK_FAILED=1
        fi
      else
        systemctl --user reload "${GATEWAY_SERVICE}.service" >/dev/null 2>&1 || systemctl --user start "${GATEWAY_SERVICE}.service" >/dev/null 2>&1 || ROLLBACK_FAILED=1
      fi
    else
      systemctl --user stop "${GATEWAY_SERVICE}.service" >/dev/null 2>&1 || true
      systemctl --user disable "${GATEWAY_SERVICE}.service" >/dev/null 2>&1 || true
    fi

    # 联合判定 1：上游构建标识恢复健康
    if [[ -n "$OLD_BUILD_ID" ]]; then
      local health_restored=0
      for _ in $(seq 1 12); do
        if OLD_OUT="$(curl -fsS --max-time 3 "http://${HEALTH_HOST}:${EFF_PORT}/api/health" 2>/dev/null)"; then
          if node -e 'const d=JSON.parse(process.argv[1]); if (d.ok !== true || d.buildId !== process.argv[2]) process.exit(1);' "$OLD_OUT" "$OLD_BUILD_ID" 2>/dev/null; then
            echo "[落笔成章] 已确认线上入口恢复至旧构建号 ${OLD_BUILD_ID}：${OLD_OUT}" >&2
            health_restored=1
            break
          fi
        fi
        sleep 1
      done
      if [[ "$health_restored" -ne 1 ]]; then
        echo "[落笔成章] 严重错误：回滚后对外健康入口未恢复至旧构建号 ${OLD_BUILD_ID}！" >&2
        ROLLBACK_FAILED=1
      fi
    fi

    # 联合判定 2：网关 MainPID 命令行路径与 sha256 哈希精确恢复
    if [[ "$GW_HAD_UNIT" -eq 1 && "$GW_RESTARTED" -eq 1 ]]; then
      local rolled_info
      rolled_info="$(read_unit_node_entry "${GATEWAY_SERVICE}.service")"
      if [[ -z "$rolled_info" ]]; then
        echo "[落笔成章] 严重错误：回滚后网关进程未存活（无法读取 MainPID）！" >&2
        ROLLBACK_FAILED=1
      else
        if ! node -e '
          const info = JSON.parse(process.argv[1]);
          const expectedEntry = process.argv[2];
          const expectedHash = process.argv[3];
          const pidOk = Number.isInteger(info.pid) && info.pid > 0;
          const entryOk = Boolean(expectedEntry) && info.entry === expectedEntry;
          const hashOk = Boolean(expectedHash) && info.hash === expectedHash;
          if (pidOk && entryOk && hashOk) {
            console.error(`[落笔成章] 已核验网关真回滚成功：MainPID=${info.pid} 工件=${info.entry} sha256=${info.hash.slice(0, 12)}`);
            process.exit(0);
          }
          console.error(
            `[落笔成章] 严重错误：网关回滚核验失败！MainPID=${info.pid || 0} 实际=${info.entry || "空"}（${(info.hash || "").slice(0, 12)}）期望=${expectedEntry || "空"}（${(expectedHash || "").slice(0, 12)}）`
          );
          process.exit(1);
        ' "$rolled_info" "$ROLLBACK_GW_ENTRY" "$ROLLBACK_GW_HASH"; then
          ROLLBACK_FAILED=1
        fi
      fi
    fi

    if [[ "$GATEWAY_ONLY_UPGRADE" -ne 1 && -n "$TARGET_SLOT" ]]; then
      systemctl --user stop "${SLOT_TEMPLATE_SERVICE}${TARGET_SLOT}.service" >/dev/null 2>&1 || true
      systemctl --user disable "${SLOT_TEMPLATE_SERVICE}${TARGET_SLOT}.service" >/dev/null 2>&1 || true
    fi
  fi

  # 4. 恢复候选槽位原环境文件
  if [[ "$GATEWAY_ONLY_UPGRADE" -ne 1 && -n "$SLOT_ENV_FILE" ]]; then
    if [[ -n "$BACKUP_SLOT_ENV" && -f "$BACKUP_SLOT_ENV" ]]; then
      rollback_restore_file "$BACKUP_SLOT_ENV" "$SLOT_ENV_FILE" 600
    elif [[ -e "$SLOT_ENV_FILE" ]]; then
      rm -f "$SLOT_ENV_FILE" 2>/dev/null || ROLLBACK_FAILED=1
    fi
  fi
}

on_exit() {
  local exit_code=$?
  if [[ "$DEPLOY_TOUCHED_STATE" -eq 1 && "$DEPLOY_COMMITTED" -ne 1 ]]; then
    rollback_state
  fi

  # 仅在正式提交或回滚核验完全成功时清理备份；若回滚失败则永久保留全部备份文件并告警，严禁删备份！
  if [[ "$DEPLOY_COMMITTED" -eq 1 || "$ROLLBACK_FAILED" -ne 1 ]]; then
    [[ -n "$BACKUP_UPSTREAM" ]] && rm -f "$BACKUP_UPSTREAM" || true
    [[ -n "$BACKUP_SLOT_ENV" ]] && rm -f "$BACKUP_SLOT_ENV" || true
    [[ -n "$BACKUP_SLOT_UNIT" ]] && rm -f "$BACKUP_SLOT_UNIT" || true
    [[ -n "$BACKUP_GW_UNIT" ]] && rm -f "$BACKUP_GW_UNIT" || true
    [[ -n "$BACKUP_GW_ENV" ]] && rm -f "$BACKUP_GW_ENV" || true
  else
    echo "[落笔成章] 严重告警：自动回滚未完全确认成功，已保留全部状态备份文件以便人工恢复：" >&2
    [[ -n "$BACKUP_UPSTREAM" && -f "$BACKUP_UPSTREAM" ]] && echo "  - BACKUP_UPSTREAM=${BACKUP_UPSTREAM}" >&2
    [[ -n "$BACKUP_SLOT_ENV" && -f "$BACKUP_SLOT_ENV" ]] && echo "  - BACKUP_SLOT_ENV=${BACKUP_SLOT_ENV}" >&2
    [[ -n "$BACKUP_SLOT_UNIT" && -f "$BACKUP_SLOT_UNIT" ]] && echo "  - BACKUP_SLOT_UNIT=${BACKUP_SLOT_UNIT}" >&2
    [[ -n "$BACKUP_GW_UNIT" && -f "$BACKUP_GW_UNIT" ]] && echo "  - BACKUP_GW_UNIT=${BACKUP_GW_UNIT}" >&2
    [[ -n "$BACKUP_GW_ENV" && -f "$BACKUP_GW_ENV" ]] && echo "  - BACKUP_GW_ENV=${BACKUP_GW_ENV}" >&2
    if [[ "$exit_code" -eq 0 ]]; then
      exit_code=1
    fi
  fi

  if [[ "$LOCK_FALLBACK_OWNED" -eq 1 ]]; then
    rm -f "$LOCK_FILE"
  fi
  exit "$exit_code"
}
trap on_exit EXIT

mkdir -p "$HOME/.config/systemd/user"

# 2. 初始化或校验 .env（已有线上运行环境若变更端口/数据目录，须显式 --allow-reconfigure）
if [[ ! -f "$ENV_FILE" ]]; then
  EFF_PORT="${ARG_PORT:-3080}"
  EFF_DATA_DIR_RAW="${ARG_DATA_DIR:-$HOME/luobi-data}"
  EFF_DATA_DIR="$(node -e 'const path=require("node:path");process.stdout.write(path.resolve(process.argv[1], process.argv[2]));' "$ROOT_DIR" "$EFF_DATA_DIR_RAW")"
  APP_SECRET="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  INIT_PWD="$(node -e "console.log(require('node:crypto').randomBytes(15).toString('base64url'))")"
  TMP_ENV="$(mktemp "${ROOT_DIR}/.env.tmp.XXXXXX")"
  chmod 600 "$TMP_ENV"
  node -e '
    const fs = require("node:fs");
    const [tmpPath, port, dataDir, secret, pwd] = process.argv.slice(1);
    const fmt = (v) => /[\s#"\x27]/.test(v) ? JSON.stringify(v) : v;
    const defaultGwOrigins = `http://127.0.0.1:${port},http://localhost:${port}`;
    const content = [
      "NODE_ENV=production",
      "HOST=127.0.0.1",
      `PORT=${fmt(port)}`,
      `DATA_DIR=${fmt(dataDir)}`,
      `APP_SECRET=${secret}`,
      "INIT_ADMIN_USERNAME=admin",
      `INIT_ADMIN_PASSWORD=${pwd}`,
      "INIT_ADMIN_DISPLAY_NAME=系统管理员",
      "TRUST_UPSTREAM_PROXY=false",
      "TRUSTED_PROXY_IPS=",
      "TRUST_PROXY=false",
      "TRUST_GATEWAY_HEADERS=false",
      "PUBLIC_ORIGIN=",
      `LUOBI_GATEWAY_ORIGINS=${fmt(defaultGwOrigins)}`,
      "SQLITE_CACHE_KB=131072",
      "JSON_BODY_LIMIT_BYTES=5242880",
      "EDITOR_JSON_BODY_LIMIT_BYTES=16777216",
      "MEMORY_JOB_CONCURRENCY=1",
      "DRAIN_TIMEOUT_MS=900000",
    ].join("\n") + "\n";
    fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  ' "$TMP_ENV" "$EFF_PORT" "$EFF_DATA_DIR" "$APP_SECRET" "$INIT_PWD"
  mv -f "$TMP_ENV" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "[落笔成章] 已首次生成安全配置 .env（权限 600，仅绑定 127.0.0.1，受控网关来源 http://127.0.0.1:${EFF_PORT}）。初始管理员随机口令请在本机查看 .env 文件，切勿外传。"
else
  chmod 600 "$ENV_FILE"
  if [[ -n "$ARG_PORT" || -n "$ARG_DATA_DIR" ]]; then
    CONFIG_DIFF="$(node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const [envPath, rootDir, nextPort, nextDataRaw] = process.argv.slice(1);
      const parsed = {};
      for (const raw of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const k = line.slice(0, eq).trim();
        let v = line.slice(eq + 1);
        if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) {
          try { v = JSON.parse(v); } catch { v = v.slice(1, -1); }
        }
        parsed[k] = v;
      }
      const curPort = String(parsed.PORT || "3080");
      const curData = path.resolve(rootDir, parsed.DATA_DIR || "./data");
      const targetData = nextDataRaw ? path.resolve(rootDir, nextDataRaw) : curData;
      const changed = (nextPort && nextPort !== curPort) || (nextDataRaw && targetData !== curData);
      process.stdout.write(changed ? "1" : "0");
    ' "$ENV_FILE" "$ROOT_DIR" "$ARG_PORT" "$ARG_DATA_DIR")"

    if [[ "$CONFIG_DIFF" == "1" && "$ALLOW_RECONFIGURE" -ne 1 ]]; then
      if ! is_unit_stopped "${GATEWAY_SERVICE}.service" \
        || ! is_unit_stopped "${SLOT_TEMPLATE_SERVICE}a.service" \
        || ! is_unit_stopped "${SLOT_TEMPLATE_SERVICE}b.service" \
        || ! is_unit_stopped "${LEGACY_SINGLE_SERVICE}.service"; then
        echo "[落笔成章] 错误：检测到服务已在运行，而命令行传入的端口或数据目录与当前 .env 不一致；为防误切数据库或重启正服务槽位，已中止。若确需迁移配置，请显式传入 --allow-reconfigure。" >&2
        exit 1
      fi
    fi

    ABS_ARG_DATA=""
    if [[ -n "$ARG_DATA_DIR" ]]; then
      ABS_ARG_DATA="$(node -e 'const path=require("node:path");process.stdout.write(path.resolve(process.argv[1], process.argv[2]));' "$ROOT_DIR" "$ARG_DATA_DIR")"
    fi
    TMP_ENV="$(mktemp "${ROOT_DIR}/.env.tmp.XXXXXX")"
    chmod 600 "$TMP_ENV"
    node -e '
      const fs = require("node:fs");
      const [envPath, tmpPath, nextPort, nextDataDir] = process.argv.slice(1);
      const fmt = (v) => /[\s#"\x27]/.test(v) ? JSON.stringify(v) : v;
      const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
      const upsert = (key, val) => {
        if (!val) return;
        const idx = lines.findIndex((l) => l.trim().startsWith(key + "="));
        const entry = `${key}=${fmt(val)}`;
        if (idx >= 0) lines[idx] = entry;
        else lines.push(entry);
      };
      upsert("PORT", nextPort);
      upsert("DATA_DIR", nextDataDir);
      const out = lines.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n") + "\n";
      fs.writeFileSync(tmpPath, out, { mode: 0o600 });
    ' "$ENV_FILE" "$TMP_ENV" "$ARG_PORT" "$ABS_ARG_DATA"
    mv -f "$TMP_ENV" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
  fi
fi

# 3. 以原项目根目录为唯一基准，解析所有绝对路径、同源排空超时、来源白名单与代理信任开关
ENV_PARSE_OUT="$(node -e '
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const [envPath, rootDir] = process.argv.slice(1);
  const parsed = {};
  for (const raw of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1);
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) {
      try { v = JSON.parse(v); } catch { v = v.slice(1, -1); }
    }
    parsed[k] = v;
  }
  const shQuote = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
  const normalizeList = (raw) =>
    String(raw || "")
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean);

  const effHost = (parsed.HOST || "127.0.0.1").trim();
  const effPort = Number(parsed.PORT || "3080");
  if (!Number.isInteger(effPort) || effPort <= 0 || effPort > 65533) {
    console.error("[落笔成章] 错误：.env 中的 PORT 无效：" + parsed.PORT);
    process.exit(1);
  }
  const effDataDir = path.resolve(rootDir, parsed.DATA_DIR || "./data");
  const rawDrain = Number(parsed.DRAIN_TIMEOUT_MS || "900000");
  const drainMs = Number.isInteger(rawDrain) && rawDrain >= 1000 ? rawDrain : 900000;
  const systemdStopSec = Math.ceil(drainMs / 1000) + 60;

  const publicOrigins = normalizeList(parsed.PUBLIC_ORIGIN);
  const explicitGwOrigins = normalizeList(parsed.LUOBI_GATEWAY_ORIGINS);
  let effectiveGwOrigins = explicitGwOrigins;
  if (effectiveGwOrigins.length === 0) {
    const autoSet = new Set();
    if (effHost === "0.0.0.0" || effHost === "::") {
      autoSet.add(`http://127.0.0.1:${effPort}`);
      autoSet.add(`http://localhost:${effPort}`);
      const ifaces = os.networkInterfaces();
      for (const list of Object.values(ifaces)) {
        for (const iface of list || []) {
          if (iface && iface.family === "IPv4" && !iface.internal && iface.address) {
            autoSet.add(`http://${iface.address}:${effPort}`);
          }
        }
      }
    } else if (effHost === "127.0.0.1" || effHost === "localhost") {
      autoSet.add(`http://127.0.0.1:${effPort}`);
      autoSet.add(`http://localhost:${effPort}`);
    } else {
      autoSet.add(`http://${effHost}:${effPort}`);
      autoSet.add(`http://127.0.0.1:${effPort}`);
      autoSet.add(`http://localhost:${effPort}`);
    }
    effectiveGwOrigins = Array.from(autoSet);
  }

  const probeOrigin = effectiveGwOrigins[0] || publicOrigins[0] || `http://127.0.0.1:${effPort}`;
  const trustGwHeaders = parsed.TRUST_GATEWAY_HEADERS === "true" ? "true" : "false";
  const trustUpstreamProxy = parsed.TRUST_UPSTREAM_PROXY === "true" ? "true" : "false";
  const trustedProxyIps = normalizeList(parsed.TRUSTED_PROXY_IPS).join(",");

  process.stdout.write(`EFF_HOST=${shQuote(effHost)}\n`);
  process.stdout.write(`EFF_PORT=${shQuote(String(effPort))}\n`);
  process.stdout.write(`SLOT_A_PORT=${shQuote(String(effPort + 1))}\n`);
  process.stdout.write(`SLOT_B_PORT=${shQuote(String(effPort + 2))}\n`);
  process.stdout.write(`EFF_DATA_DIR=${shQuote(effDataDir)}\n`);
  process.stdout.write(`EFF_DRAIN_MS=${shQuote(String(drainMs))}\n`);
  process.stdout.write(`SYSTEMD_STOP_SEC=${shQuote(String(systemdStopSec))}\n`);
  process.stdout.write(`EFF_PUBLIC_ORIGINS=${shQuote(publicOrigins.join(","))}\n`);
  process.stdout.write(`EFF_GATEWAY_ORIGINS=${shQuote(effectiveGwOrigins.join(","))}\n`);
  process.stdout.write(`VERIFY_SAME_ORIGIN=${shQuote(probeOrigin)}\n`);
  process.stdout.write(`EFF_TRUST_GATEWAY_HEADERS=${shQuote(trustGwHeaders)}\n`);
  process.stdout.write(`EFF_TRUST_UPSTREAM_PROXY=${shQuote(trustUpstreamProxy)}\n`);
  process.stdout.write(`EFF_TRUSTED_PROXY_IPS=${shQuote(trustedProxyIps)}\n`);
' "$ENV_FILE" "$ROOT_DIR")" || exit 1
eval "$ENV_PARSE_OUT"

HEALTH_HOST="$EFF_HOST"
if [[ "$HEALTH_HOST" == "0.0.0.0" || "$HEALTH_HOST" == "::" ]]; then
  HEALTH_HOST="127.0.0.1"
fi

# 代理信任边界与来源白名单前置强校验（防上线后浏览器 403 或伪造代理头风险）
if [[ "$EFF_TRUST_UPSTREAM_PROXY" == "true" && -z "$EFF_TRUSTED_PROXY_IPS" ]]; then
  echo "[落笔成章] 错误：.env 已开启 TRUST_UPSTREAM_PROXY=true，但未配置 TRUSTED_PROXY_IPS 白名单；已中止发布。" >&2
  exit 1
fi
if [[ "$EFF_TRUST_GATEWAY_HEADERS" == "true" && -z "$EFF_PUBLIC_ORIGINS" && -z "$EFF_GATEWAY_ORIGINS" ]]; then
  echo "[落笔成章] 错误：.env 已开启 TRUST_GATEWAY_HEADERS=true，但 PUBLIC_ORIGIN 与 LUOBI_GATEWAY_ORIGINS 均为空；请至少配置一个受控来源白名单后重试。" >&2
  exit 1
fi

# 检查是否存在仍在运行的旧无租约单服务：首次迁移必须显式 --migrate-legacy
LEGACY_ACTIVE=0
if ! is_unit_stopped "${LEGACY_SINGLE_SERVICE}.service"; then
  LEGACY_ACTIVE=1
  if [[ "$MIGRATE_LEGACY" -ne 1 ]]; then
    echo "[落笔成章] 检测到旧单服务单元 ${LEGACY_SINGLE_SERVICE}.service 正在运行。首次升级至双槽位租约模式需要短暂维护窗口等待旧进程安全退出，请在低峰窗口执行：./scripts/deploy-linux.sh --migrate-legacy" >&2
    exit 1
  fi
fi

LEGACY_ASSETS_DIR="${EFF_DATA_DIR}/legacy-web-assets"
UPSTREAM_FILE="${EFF_DATA_DIR}/active-upstream.json"
ACTIVE_GATEWAY_ENV="${EFF_DATA_DIR}/active-gateway.env"
PREV_GATEWAY_ENV="${EFF_DATA_DIR}/previous-gateway.env"
RELEASES_ROOT="${ROOT_DIR}/.releases"
mkdir -p "$EFF_DATA_DIR" "$LEGACY_ASSETS_DIR" "$RELEASES_ROOT"

# 前置探测 cgroup v2 与 memory 控制器委派情况
detect_cgroup_memory_support
if [[ "$CGROUP_MEMORY_DELEGATED" -eq 1 ]]; then
  echo "[落笔成章] 检测到 ${CGROUP_DETECT_DETAIL}（swap.max=${CGROUP_SWAP_SUPPORTED}），将启用用户态内存护栏。"
else
  echo "[落笔成章] 警告：${CGROUP_DETECT_DETAIL}，本次跳过 MemoryHigh/MemoryMax/MemorySwapMax 写入，仅启用 Node 堆上限、NOFILE 与 TasksMax 护栏。" >&2
fi

# 4. 确定当前活跃槽位与候选空闲槽位（A/B 交替）
UPSTREAM_PARSE_OUT="$(node -e '
  const fs = require("node:fs");
  const shQuote = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
  let slot = "", buildId = "", port = "";
  try {
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (d.slot === "a" || d.slot === "b") {
      slot = d.slot;
      buildId = typeof d.buildId === "string" ? d.buildId : "";
      port = String(d.port || "");
    }
  } catch {}
  process.stdout.write(`CURRENT_SLOT=${shQuote(slot)}\n`);
  process.stdout.write(`OLD_BUILD_ID=${shQuote(buildId)}\n`);
  process.stdout.write(`OLD_PORT=${shQuote(port)}\n`);
' "$UPSTREAM_FILE")" || exit 1
eval "$UPSTREAM_PARSE_OUT"

if [[ "$CURRENT_SLOT" == "a" ]]; then
  TARGET_SLOT="b"
  TARGET_PORT="$SLOT_B_PORT"
  OLD_SLOT="a"
elif [[ "$CURRENT_SLOT" == "b" ]]; then
  TARGET_SLOT="a"
  TARGET_PORT="$SLOT_A_PORT"
  OLD_SLOT="b"
else
  TARGET_SLOT="a"
  TARGET_PORT="$SLOT_A_PORT"
  OLD_SLOT=""
fi

# 4.5 在任何构建、覆盖或重启之前，严格定位/归档当前运行中旧网关的不可变完整快照
#     注意：先捕获预检输出并显式检查退出码，绝不用 eval "$(node ...)" 吞掉非零退出！
#     若旧网关正在运行但无法以历史记录（gateway.sha256 或已验收活跃旧槽快照）证明其可恢复的完整快照，立即中止发布！
LIVE_GW_JSON=""
GW_IS_RUNNING_PRE=0
if ! is_unit_stopped "${GATEWAY_SERVICE}.service"; then
  GW_IS_RUNNING_PRE=1
  LIVE_GW_JSON="$(read_unit_node_entry "${GATEWAY_SERVICE}.service")"
fi

GW_PRECHECK_OUT="$(node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const { execFileSync } = require("node:child_process");

  const [rootDir, releasesRoot, dataDir, activeGwEnvPath, gwRunningFlag, liveGwJson, oldBuildId] = process.argv.slice(1);
  const shQuote = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
  const gwRunning = gwRunningFlag === "1";

  const sha256File = (p) => {
    try {
      if (p && fs.existsSync(p)) {
        return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
      }
    } catch {}
    return "";
  };
  const parseEnvFile = (p) => {
    const out = {};
    if (!fs.existsSync(p)) return out;
    for (const raw of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1);
      if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) {
        try { v = JSON.parse(v); } catch { v = v.slice(1, -1); }
      }
      out[k] = v;
    }
    return out;
  };
  const extractBuildIdFromReleasePath = (p) => {
    if (!p) return "";
    const resolved = path.resolve(p);
    const rel = path.relative(releasesRoot, resolved);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
    return rel.split(path.sep)[0] || "";
  };
  const findReleaseByGatewayHash = (targetHash) => {
    if (!targetHash || !fs.existsSync(releasesRoot)) return null;
    const dirs = fs.readdirSync(releasesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => {
        const full = path.join(releasesRoot, e.name);
        return { name: e.name, full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const d of dirs) {
      const cand = path.join(d.full, "server/dist/gateway.js");
      if (fs.existsSync(cand) && sha256File(cand) === targetHash) {
        return { buildId: d.name, entry: cand, hash: targetHash };
      }
    }
    return null;
  };

  let existingEntry = "";
  let existingBuildId = "";
  let existingHash = "";
  let migrationNote = "";
  let liveIsVersioned = false;

  const activeEnv = parseEnvFile(activeGwEnvPath);
  if (activeEnv.GATEWAY_ENTRY && fs.existsSync(activeEnv.GATEWAY_ENTRY)) {
    const bid = extractBuildIdFromReleasePath(activeEnv.GATEWAY_ENTRY);
    if (bid) {
      existingEntry = path.resolve(activeEnv.GATEWAY_ENTRY);
      existingBuildId = activeEnv.GATEWAY_BUILD_ID || bid;
      existingHash = sha256File(existingEntry);
    }
  }

  let liveInfo = null;
  if (liveGwJson) {
    try { liveInfo = JSON.parse(liveGwJson); } catch {}
  }

  if (gwRunning) {
    if (!liveInfo || !liveInfo.entry) {
      console.error("[落笔成章] 错误：检测到网关正在运行，但无法读取其 MainPID 命令行入口，无法保证可回滚性；已中止发布。");
      process.exit(1);
    }
    const recordedHash = (() => {
      try { return fs.readFileSync(path.join(dataDir, "gateway.sha256"), "utf8").trim(); } catch { return ""; }
    })();
    const liveBuildId = extractBuildIdFromReleasePath(liveInfo.entry);
    if (liveBuildId) {
      if (!fs.existsSync(liveInfo.entry)) {
        console.error(`[落笔成章] 错误：运行中网关对应的快照文件已缺失（${liveInfo.entry}），无法保证可回滚性；已中止发布。`);
        process.exit(1);
      }
      const actualHash = sha256File(liveInfo.entry);
      if (recordedHash && actualHash !== recordedHash) {
        console.error(`[落笔成章] 错误：运行中网关快照哈希（${actualHash.slice(0, 12)}）与记录的 gateway.sha256（${recordedHash.slice(0, 12)}）不一致；已中止发布。`);
        process.exit(1);
      }
      existingEntry = path.resolve(liveInfo.entry);
      existingBuildId = liveBuildId;
      existingHash = actualHash;
      liveIsVersioned = true;
    } else {
      // 首次从旧工作区路径（ROOT_DIR/server/dist/gateway.js）迁移：
      // 严禁在缺少历史哈希或历史完整快照证据时把当前工作区磁盘文件当成有效旧基线！
      const diskHash = liveInfo.hash || sha256File(liveInfo.entry);
      if (recordedHash) {
        const matchedByRecorded = findReleaseByGatewayHash(recordedHash);
        if (matchedByRecorded) {
          existingEntry = matchedByRecorded.entry;
          existingBuildId = matchedByRecorded.buildId;
          existingHash = matchedByRecorded.hash;
          migrationNote = `首次网关版本化迁移：已按历史 gateway.sha256 精确锁定旧网关完整快照 ${existingBuildId}`;
        } else if (diskHash && recordedHash === diskHash) {
          if (fs.existsSync(path.join(rootDir, "server/dist/gateway.js")) && fs.existsSync(path.join(rootDir, "web/dist"))) {
            const legacyId = `gw-legacy-${recordedHash.slice(0, 12)}`;
            const legacyDir = path.join(releasesRoot, legacyId);
            if (!fs.existsSync(legacyDir)) {
              execFileSync(process.execPath, [
                path.join(rootDir, "scripts/create-release-snapshot.mjs"),
                rootDir,
                releasesRoot,
                legacyId,
              ], { stdio: "pipe" });
            }
            const archivedEntry = path.join(legacyDir, "server/dist/gateway.js");
            const archivedHash = sha256File(archivedEntry);
            if (!archivedHash || archivedHash !== recordedHash) {
              console.error(`[落笔成章] 错误：归档旧网关快照 ${legacyId} 后哈希核验失败，已中止发布。`);
              process.exit(1);
            }
            existingEntry = archivedEntry;
            existingBuildId = legacyId;
            existingHash = archivedHash;
            migrationNote = `首次网关版本化迁移：已按历史 gateway.sha256 校验工作区并将旧网关归档为不可变快照 ${legacyId}`;
          } else {
            console.error("[落笔成章] 错误：当前网关运行在旧工作区路径且缺少完整构建产物，无法归档可回滚的旧网关快照；已中止发布。");
            process.exit(1);
          }
        } else {
          console.error(
            `[落笔成章] 错误：当前网关运行在旧工作区路径（${liveInfo.entry}），磁盘哈希（${(diskHash || "空").slice(0, 12)}）与运行记录 gateway.sha256（${recordedHash.slice(0, 12)}）不一致，且 .releases 中未找到匹配旧哈希的完整快照！为防升级失败后无法真回滚，已中止发布。`
          );
          process.exit(1);
        }
      } else {
        // 无 gateway.sha256 记录：仅当已验收的活跃旧槽位快照（.releases/<oldBuildId>）存在且其 gateway.js 与当前工作区未被覆盖的磁盘哈希完全一致时才允许复用该历史快照；否则一律中止！
        const oldReleaseEntry = oldBuildId ? path.join(releasesRoot, oldBuildId, "server/dist/gateway.js") : "";
        const oldReleaseHash = oldReleaseEntry ? sha256File(oldReleaseEntry) : "";
        if (oldReleaseHash && diskHash && oldReleaseHash === diskHash) {
          existingEntry = oldReleaseEntry;
          existingBuildId = oldBuildId;
          existingHash = oldReleaseHash;
          migrationNote = `首次网关版本化迁移：虽无 gateway.sha256，但已通过活跃旧槽位历史快照 ${oldBuildId} 证明并锁定旧网关完整快照`;
        } else {
          console.error(
            `[落笔成章] 错误：当前网关运行在旧工作区路径（${liveInfo.entry}），且缺少历史 gateway.sha256 记录与匹配的旧槽位快照证据，无法证明磁盘文件未被新构建覆盖！为防误将新文件当旧快照归档，已中止发布。请先核实旧快照或补齐 gateway.sha256 后重试。`
          );
          process.exit(1);
        }
      }
    }
  }

  process.stdout.write(`EXISTING_GW_ENTRY=${shQuote(existingEntry)}\n`);
  process.stdout.write(`EXISTING_GW_BUILD_ID=${shQuote(existingBuildId)}\n`);
  process.stdout.write(`EXISTING_GW_HASH=${shQuote(existingHash)}\n`);
  process.stdout.write(`LIVE_GW_IS_VERSIONED=${liveIsVersioned ? 1 : 0}\n`);
  process.stdout.write(`GW_MIGRATION_NOTE=${shQuote(migrationNote)}\n`);
' "$ROOT_DIR" "$RELEASES_ROOT" "$EFF_DATA_DIR" "$ACTIVE_GATEWAY_ENV" "$GW_IS_RUNNING_PRE" "$LIVE_GW_JSON" "$OLD_BUILD_ID")" || exit 1
eval "$GW_PRECHECK_OUT"

if [[ -n "$GW_MIGRATION_NOTE" ]]; then
  echo "[落笔成章] ${GW_MIGRATION_NOTE}"
fi

# 代理信任阶段前置校验：若已开启 TRUST_GATEWAY_HEADERS=true，且本次是路径 A（不重启网关），运行中网关必须已是版本化新网关
if [[ "$EFF_TRUST_GATEWAY_HEADERS" == "true" && "$RELOAD_GATEWAY" -ne 1 && "$GW_IS_RUNNING_PRE" -eq 1 && "$LIVE_GW_IS_VERSIONED" -ne 1 ]]; then
  echo "[落笔成章] 错误：检测到 .env 已开启 TRUST_GATEWAY_HEADERS=true，但运行中网关尚未升级为版本化新网关！请先将 TRUST_GATEWAY_HEADERS 改回 false 并按两步规范升级网关后再开启。" >&2
  exit 1
fi

# 5. 判断是否进入维护窗纯网关升级（步骤 2：传入 --reload-gateway 且已有已验收的活跃应用槽位）
#    直接复用已验收的活跃快照（.releases/<OLD_BUILD_ID>），绝不重新构建新 buildId、绝不重切应用槽位！
if [[ "$RELOAD_GATEWAY" -eq 1 && "$LEGACY_ACTIVE" -eq 0 && -n "$CURRENT_SLOT" && -n "$OLD_BUILD_ID" ]]; then
  RELEASE_DIR="${RELEASES_ROOT}/${OLD_BUILD_ID}"
  if [[ ! -d "$RELEASE_DIR" || ! -f "${RELEASE_DIR}/server/dist/gateway.js" || ! -f "${RELEASE_DIR}/web/dist/version.json" ]]; then
    echo "[落笔成章] 错误：维护窗 --reload-gateway 期望复用活跃槽位 ${CURRENT_SLOT} 的完整快照 ${RELEASE_DIR}，但快照或网关入口缺失；请先执行步骤 1 切槽发布后再升级网关。" >&2
    exit 1
  fi

  # 校验当前活跃应用槽位健康且确实运行在 OLD_BUILD_ID
  ACTIVE_CHECK_OUT="$(curl -fsS --max-time 3 "http://127.0.0.1:${OLD_PORT}/api/health" 2>/dev/null || true)"
  if ! node -e '
    const d = process.argv[1] ? JSON.parse(process.argv[1]) : null;
    if (!d || d.ok !== true || d.app !== "落笔成章" || d.buildId !== process.argv[2]) process.exit(1);
  ' "$ACTIVE_CHECK_OUT" "$OLD_BUILD_ID" 2>/dev/null; then
    echo "[落笔成章] 错误：当前活跃槽位 ${CURRENT_SLOT}（127.0.0.1:${OLD_PORT}）健康校验未命中 ${OLD_BUILD_ID}，中止纯网关升级。" >&2
    exit 1
  fi

  # 校验工作区构建产物与活跃快照的一致性（防误在未切槽前用新构建跑 --reload-gateway）
  if [[ -f "${ROOT_DIR}/web/dist/version.json" ]]; then
    WS_BUILD_ID="$(node -e 'const fs=require("node:fs"); try { process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).buildId || "")); } catch {}' "${ROOT_DIR}/web/dist/version.json")"
    if [[ -n "$WS_BUILD_ID" && "$WS_BUILD_ID" != "$OLD_BUILD_ID" ]]; then
      echo "[落笔成章] 错误：工作区当前构建号（${WS_BUILD_ID}）与线上活跃槽位构建号（${OLD_BUILD_ID}）不一致！为防止误用旧快照或二次切槽，请先执行步骤 1（./scripts/deploy-linux.sh [--skip-build]）切槽上线新应用，再执行 --reload-gateway 升级网关。" >&2
      exit 1
    fi
    if [[ -f "${ROOT_DIR}/server/dist/gateway.js" ]]; then
      ROOT_GW_HASH="$(node -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "${ROOT_DIR}/server/dist/gateway.js")"
      REL_GW_HASH="$(node -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "${RELEASE_DIR}/server/dist/gateway.js")"
      if [[ "$ROOT_GW_HASH" != "$REL_GW_HASH" ]]; then
        echo "[落笔成章] 错误：工作区 server/dist/gateway.js 与活跃快照 ${OLD_BUILD_ID} 哈希不一致，禁止覆写不可变快照，请先重新构建新构建号并执行步骤 1 切槽发布。" >&2
        exit 1
      fi
    fi
  fi

  NEW_BUILD_ID="$OLD_BUILD_ID"
  NEW_VERSION="$(node -e 'const fs=require("node:fs"); const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String(m.version || "1.0.0"));' "${RELEASE_DIR}/web/dist/version.json")"
  GATEWAY_ONLY_UPGRADE=1
  echo "[落笔成章] 维护窗路径 B：直接复用已验收活跃槽位 ${CURRENT_SLOT} 的完整快照 ${NEW_BUILD_ID}（V${NEW_VERSION}）升级版本化网关（不重新构建、不重切应用槽位）。"
else
  # 常规双槽位发布（路径 A 或首次部署）：
  # 严格检查候选槽位完全退出，绝不覆写运行中槽位配置
  if ! is_unit_stopped "${SLOT_TEMPLATE_SERVICE}${TARGET_SLOT}.service"; then
    echo "[落笔成章] 候选槽位 ${TARGET_SLOT} 仍在运行或排空旧连接，等待其完全退出..."
    if ! wait_unit_stopped "${SLOT_TEMPLATE_SERVICE}${TARGET_SLOT}.service" 30; then
      echo "[落笔成章] 错误：候选槽位 ${TARGET_SLOT} 仍在处理未结束的长对话，为防止中断员工对话已中止本次发布，请稍后重试。" >&2
      exit 1
    fi
  fi

  # 构建前归档现有前端静态资源，避免老页面在过渡期 404 白屏
  if [[ -d "${ROOT_DIR}/web/dist/assets" ]]; then
    node "${ROOT_DIR}/scripts/archive-web-assets.mjs" "${ROOT_DIR}/web/dist/assets" "$LEGACY_ASSETS_DIR"
  fi

  if [[ "$SKIP_BUILD" -ne 1 ]]; then
    echo "[落笔成章] 安装依赖并构建生产产物..."
    CI=true NODE_ENV=development pnpm install --frozen-lockfile --prod=false
    pnpm build
  else
    echo "[落笔成章] 已指定 --skip-build，直接使用现有构建产物..."
  fi

  MANIFEST_PARSE_OUT="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const manifestPath = path.join(process.argv[1], "web/dist/version.json");
    const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const shQuote = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
    process.stdout.write(`NEW_VERSION=${shQuote(m.version || "1.0.0")}\n`);
    process.stdout.write(`NEW_BUILD_ID=${shQuote(m.buildId || "")}\n`);
  ' "$ROOT_DIR")" || exit 1
  eval "$MANIFEST_PARSE_OUT"

  RELEASE_DIR="${RELEASES_ROOT}/${NEW_BUILD_ID}"

  # 创建独立、物理/CoW 隔离依赖的不可变发布快照（拒绝重用或非法构建号）
  node "${ROOT_DIR}/scripts/create-release-snapshot.mjs" "$ROOT_DIR" "$RELEASES_ROOT" "$NEW_BUILD_ID"

  if [[ -d "${RELEASE_DIR}/web/dist/assets" ]]; then
    node "${ROOT_DIR}/scripts/archive-web-assets.mjs" "${RELEASE_DIR}/web/dist/assets" "$LEGACY_ASSETS_DIR"
  fi
fi

NEW_GW_ENTRY="${RELEASE_DIR}/server/dist/gateway.js"
if [[ ! -f "$NEW_GW_ENTRY" ]]; then
  echo "[落笔成章] 错误：发布快照缺少网关入口文件 ${NEW_GW_ENTRY}" >&2
  exit 1
fi
NEW_GW_HASH="$(node -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$NEW_GW_ENTRY")"

# 判断本次是否需要切换网关版本（路径 B：首次启动网关或显式 --reload-gateway；路径 A：纯切槽保持运行中旧网关）
GW_IS_STOPPED=0
if is_unit_stopped "${GATEWAY_SERVICE}.service"; then
  GW_IS_STOPPED=1
fi
WILL_SWITCH_GATEWAY=0
if [[ "$RELOAD_GATEWAY" -eq 1 || "$GW_IS_STOPPED" -eq 1 ]]; then
  WILL_SWITCH_GATEWAY=1
fi

# 监听队列测量能力前置检查（启动/切槽/重启网关前即确认本机具备 ss 或 /proc/net/tcp{,6}，绝不允许无证据跳过提交）
assert_backlog_probe_available || exit 1

# 路径 A 强门禁：纯切槽严禁在缺失有效旧快照时将 active-gateway.env 指向新工件
if [[ "$WILL_SWITCH_GATEWAY" -ne 1 ]]; then
  if [[ -z "$EXISTING_GW_ENTRY" || ! -f "$EXISTING_GW_ENTRY" || "$EXISTING_GW_ENTRY" != *"/.releases/"* ]]; then
    echo "[落笔成章] 错误：路径 A 纯切槽无法确认运行中旧网关对应的不可变快照（${EXISTING_GW_ENTRY:-空}），拒绝写入新工件指针；已中止发布。" >&2
    exit 1
  fi
fi

if [[ "$GATEWAY_ONLY_UPGRADE" -ne 1 ]]; then
  echo "[落笔成章] 准备发布版本 V${NEW_VERSION}（构建 ${NEW_BUILD_ID}）到空闲槽位 ${TARGET_SLOT}（127.0.0.1:${TARGET_PORT}）..."
fi

# 6. 备份切换前所有可变状态（进入受回滚保护区）
SLOT_UNIT_FILE="$HOME/.config/systemd/user/${SLOT_TEMPLATE_SERVICE}.service"
GATEWAY_UNIT_FILE="$HOME/.config/systemd/user/${GATEWAY_SERVICE}.service"
SLOT_ENV_FILE="${EFF_DATA_DIR}/slot-${TARGET_SLOT}.env"

if [[ -f "$UPSTREAM_FILE" ]]; then
  BACKUP_UPSTREAM="$(mktemp "${EFF_DATA_DIR}/.backup-upstream.XXXXXX")"
  cp -p "$UPSTREAM_FILE" "$BACKUP_UPSTREAM"
fi
if [[ "$GATEWAY_ONLY_UPGRADE" -ne 1 && -f "$SLOT_ENV_FILE" ]]; then
  BACKUP_SLOT_ENV="$(mktemp "${EFF_DATA_DIR}/.backup-slot-env.XXXXXX")"
  cp -p "$SLOT_ENV_FILE" "$BACKUP_SLOT_ENV"
fi
if [[ -f "$SLOT_UNIT_FILE" ]]; then
  BACKUP_SLOT_UNIT="$(mktemp "${EFF_DATA_DIR}/.backup-slot-unit.XXXXXX")"
  cp -p "$SLOT_UNIT_FILE" "$BACKUP_SLOT_UNIT"
fi
if [[ -f "$GATEWAY_UNIT_FILE" ]]; then
  GW_HAD_UNIT=1
  BACKUP_GW_UNIT="$(mktemp "${EFF_DATA_DIR}/.backup-gw-unit.XXXXXX")"
  cp -p "$GATEWAY_UNIT_FILE" "$BACKUP_GW_UNIT"
fi
if [[ -f "$ACTIVE_GATEWAY_ENV" ]]; then
  BACKUP_GW_ENV="$(mktemp "${EFF_DATA_DIR}/.backup-gw-env.XXXXXX")"
  cp -p "$ACTIVE_GATEWAY_ENV" "$BACKUP_GW_ENV"
fi

ROLLBACK_GW_ENTRY="$EXISTING_GW_ENTRY"
ROLLBACK_GW_HASH="$EXISTING_GW_HASH"

DEPLOY_TOUCHED_STATE=1

# 若为首次从旧无租约单服务迁移：先排空并停止旧单服务等待完全退出，再启动首个带租约的新槽位
if [[ "$LEGACY_ACTIVE" -eq 1 ]]; then
  echo "[落笔成章] 首次双槽位迁移：正在等待旧单服务 ${LEGACY_SINGLE_SERVICE}.service 安全排空退出..."
  systemctl --user disable --now "${LEGACY_SINGLE_SERVICE}.service" >/dev/null 2>&1 || true
  LEGACY_WAS_STOPPED=1
  if ! wait_unit_stopped "${LEGACY_SINGLE_SERVICE}.service" "$SYSTEMD_STOP_SEC"; then
    echo "[落笔成章] 错误：旧单服务未能按时退出，中止迁移并恢复旧服务。" >&2
    exit 1
  fi
fi

# 7. 生成严格遵循 systemd v255 语法且带用户态资源护栏的单元文件：
#    - WorkingDirectory / EnvironmentFile 不包外层双引号，仅转义 % -> %%；
#    - Environment / ExecStart 按参数规则使用双引号转义；
#    - 不写入用户态非法的 OOMScoreAdjust=-200；
#    - 仅在已探测 cgroup v2 且委派 memory 控制器时启用 MemoryHigh/MemoryMax（及支持的 MemorySwapMax=0）；
#    - 网关通过 active-gateway.env 中的 GATEWAY_ENTRY 指向不可变完整发布快照，实现真正版本化与真回滚。
NODE_BIN="$(command -v node)"
SERVICE_LANG="${LANG:-C.UTF-8}"
SERVICE_TZ="${TZ:-Asia/Shanghai}"

# 路径 B（--reload-gateway 或首次启动）：将 active-gateway.env 切换至新发布快照的完整网关工件
# 路径 A（纯切槽不重启网关）：仅在 active-gateway.env 尚不存在时锚定至已验证的旧不可变快照（绝不写成新工件）
if [[ "$WILL_SWITCH_GATEWAY" -eq 1 ]]; then
  write_gateway_env_file "$ACTIVE_GATEWAY_ENV" "$NEW_GW_ENTRY" "$NEW_BUILD_ID" "$NEW_GW_HASH"
elif [[ ! -f "$ACTIVE_GATEWAY_ENV" ]]; then
  write_gateway_env_file "$ACTIVE_GATEWAY_ENV" "$EXISTING_GW_ENTRY" "$EXISTING_GW_BUILD_ID" "$EXISTING_GW_HASH"
fi

node -e '
  const fs = require("node:fs");
  const [
    slotUnit,
    gwUnit,
    rootDir,
    envFile,
    dataDir,
    upstreamFile,
    activeGwEnvFile,
    slotAPort,
    nodeBin,
    stopSec,
    svcLang,
    svcTz,
    cgMemFlag,
    cgSwapFlag,
    gatewayOnlyFlag,
  ] = process.argv.slice(1);

  const sdPath = (v) => String(v).replace(/%/g, "%%");
  const sdArgQuote = (v) => "\"" + String(v).replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/%/g, "%%") + "\"";
  const cgMem = cgMemFlag === "1";
  const cgSwap = cgSwapFlag === "1";
  const gatewayOnly = gatewayOnlyFlag === "1";

  const slotLines = [
    "[Unit]",
    "Description=落笔成章 — 应用槽位 %i",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${sdPath(rootDir)}`,
    `EnvironmentFile=${sdPath(envFile)}`,
    `EnvironmentFile=${sdPath(dataDir)}/slot-%i.env`,
    `Environment=${sdArgQuote("LANG=" + svcLang)}`,
    `Environment=${sdArgQuote("TZ=" + svcTz)}`,
    `Environment=${sdArgQuote("NODE_OPTIONS=--max-old-space-size=2048")}`,
    `Environment=${sdArgQuote("UV_THREADPOOL_SIZE=8")}`,
    `ExecStart=${sdArgQuote(nodeBin)} \${RELEASE_SERVER_ENTRY}`,
    "Restart=on-failure",
    "RestartSec=3",
    "KillSignal=SIGTERM",
    `TimeoutStopSec=${stopSec}`,
    "LimitNOFILE=65536",
    "TasksMax=512",
  ];
  if (cgMem) {
    slotLines.push("MemoryAccounting=yes");
    slotLines.push("MemoryHigh=2560M");
    slotLines.push("MemoryMax=3584M");
    if (cgSwap) slotLines.push("MemorySwapMax=0");
  }
  slotLines.push("", "[Install]", "WantedBy=default.target", "");

  const gwLines = [
    "[Unit]",
    "Description=落笔成章 — 本地不停机切换网关",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${sdPath(rootDir)}`,
    `EnvironmentFile=${sdPath(envFile)}`,
    `EnvironmentFile=${sdPath(activeGwEnvFile)}`,
    `Environment=${sdArgQuote("LANG=" + svcLang)}`,
    `Environment=${sdArgQuote("TZ=" + svcTz)}`,
    `Environment=${sdArgQuote("NODE_OPTIONS=--max-old-space-size=512")}`,
    `Environment=${sdArgQuote("APP_ROOT_DIR=" + rootDir)}`,
    `Environment=${sdArgQuote("DATA_DIR=" + dataDir)}`,
    `Environment=${sdArgQuote("UPSTREAM_FILE=" + upstreamFile)}`,
    `Environment=${sdArgQuote("DEFAULT_UPSTREAM_PORT=" + slotAPort)}`,
    `ExecStart=${sdArgQuote(nodeBin)} \${GATEWAY_ENTRY}`,
    "ExecReload=/bin/kill -HUP $MAINPID",
    "Restart=always",
    "RestartSec=2",
    "TimeoutStopSec=60",
    "LimitNOFILE=65536",
    "TasksMax=256",
  ];
  if (cgMem) {
    gwLines.push("MemoryAccounting=yes");
    gwLines.push("MemoryHigh=512M");
    gwLines.push("MemoryMax=1G");
    if (cgSwap) gwLines.push("MemorySwapMax=0");
  }
  gwLines.push("", "[Install]", "WantedBy=default.target", "");

  const writeAtomic = (dest, content) => {
    const tmp = `${dest}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, content, { mode: 0o644 });
    fs.renameSync(tmp, dest);
  };
  if (!gatewayOnly) {
    writeAtomic(slotUnit, slotLines.join("\n"));
  }
  writeAtomic(gwUnit, gwLines.join("\n"));
' \
  "$SLOT_UNIT_FILE" \
  "$GATEWAY_UNIT_FILE" \
  "$ROOT_DIR" \
  "$ENV_FILE" \
  "$EFF_DATA_DIR" \
  "$UPSTREAM_FILE" \
  "$ACTIVE_GATEWAY_ENV" \
  "$SLOT_A_PORT" \
  "$NODE_BIN" \
  "$SYSTEMD_STOP_SEC" \
  "$SERVICE_LANG" \
  "$SERVICE_TZ" \
  "$CGROUP_MEMORY_DELEGATED" \
  "$CGROUP_SWAP_SUPPORTED" \
  "$GATEWAY_ONLY_UPGRADE"

# 8. 非纯网关升级时：写入候选槽位环境文件（显式注入受控 LUOBI_GATEWAY_ORIGINS）、拉起候选槽位并严格验收健康与护栏
if [[ "$GATEWAY_ONLY_UPGRADE" -ne 1 ]]; then
  TMP_SLOT_ENV="$(mktemp "${SLOT_ENV_FILE}.tmp.XXXXXX")"
  chmod 600 "$TMP_SLOT_ENV"
  node -e '
    const fs = require("node:fs");
    const [tmpPath, port, rootDir, dataDir, entry, webDist, legacyAssets, drainMs, gwOrigins] = process.argv.slice(1);
    const fmt = (v) => /[\s#"\x27]/.test(v) ? JSON.stringify(v) : v;
    const lines = [
      "HOST=127.0.0.1",
      `PORT=${fmt(port)}`,
      `APP_ROOT_DIR=${fmt(rootDir)}`,
      `DATA_DIR=${fmt(dataDir)}`,
      `RELEASE_SERVER_ENTRY=${fmt(entry)}`,
      `WEB_DIST_DIR=${fmt(webDist)}`,
      `LEGACY_ASSETS_DIR=${fmt(legacyAssets)}`,
      `DRAIN_TIMEOUT_MS=${fmt(drainMs)}`,
      `LUOBI_GATEWAY_ORIGINS=${fmt(gwOrigins)}`,
    ];
    fs.writeFileSync(tmpPath, lines.join("\n") + "\n", { mode: 0o600 });
  ' "$TMP_SLOT_ENV" "$TARGET_PORT" "$ROOT_DIR" "$EFF_DATA_DIR" "${RELEASE_DIR}/server/dist/index.js" "${RELEASE_DIR}/web/dist" "$LEGACY_ASSETS_DIR" "$EFF_DRAIN_MS" "$EFF_GATEWAY_ORIGINS"
  mv -f "$TMP_SLOT_ENV" "$SLOT_ENV_FILE"
  chmod 600 "$SLOT_ENV_FILE"

  systemctl --user daemon-reload

  systemctl --user restart "${SLOT_TEMPLATE_SERVICE}${TARGET_SLOT}.service"

  echo "[落笔成章] 正在校验候选槽位 ${TARGET_SLOT}（http://127.0.0.1:${TARGET_PORT}/api/health）..."
  SLOT_OK=0
  for _ in $(seq 1 15); do
    if HEALTH_OUT="$(curl -fsS --max-time 3 "http://127.0.0.1:${TARGET_PORT}/api/health" 2>/dev/null)"; then
      if node -e '
        const d = JSON.parse(process.argv[1]);
        if (d.ok !== true || d.app !== "落笔成章" || d.buildId !== process.argv[2]) process.exit(1);
      ' "$HEALTH_OUT" "$NEW_BUILD_ID" 2>/dev/null; then
        echo "$HEALTH_OUT"
        SLOT_OK=1
        break
      fi
    fi
    sleep 1
  done

  if [[ "$SLOT_OK" -ne 1 ]]; then
    echo "[落笔成章] 发布中止：候选槽位 ${TARGET_SLOT} 健康检查未通过，请查看日志：journalctl --user -u ${SLOT_TEMPLATE_SERVICE}${TARGET_SLOT}.service -n 50" >&2
    exit 1
  fi

  # 提交前严格校验候选槽位运行态护栏（MainPID / Send-Q>=2048 / NOFILE>=65536 / 有效 cgroup 内存上限）
  verify_service_guardrails \
    "${SLOT_TEMPLATE_SERVICE}${TARGET_SLOT}.service" \
    "$TARGET_PORT" \
    "新上线应用槽位 ${TARGET_SLOT}" \
    2048 \
    2684354560 \
    3758096384 \
    1

  # 原子切换上游指针文件
  TMP_UPSTREAM="$(mktemp "${UPSTREAM_FILE}.tmp.XXXXXX")"
  node -e '
    const fs = require("node:fs");
    const [tmpPath, port, slot, version, buildId] = process.argv.slice(1);
    const payload = {
      host: "127.0.0.1",
      port: Number(port),
      slot,
      version,
      buildId,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  ' "$TMP_UPSTREAM" "$TARGET_PORT" "$TARGET_SLOT" "$NEW_VERSION" "$NEW_BUILD_ID"
  mv -f "$TMP_UPSTREAM" "$UPSTREAM_FILE"
else
  systemctl --user daemon-reload
fi

# 9. 执行网关切流（路径 A：reload 不中断；路径 B：先立 GW_RESTARTED=1 再 restart 至完整快照新网关）
GW_PENDING_NOTICE=0
if [[ "$WILL_SWITCH_GATEWAY" -eq 1 ]]; then
  # 必须在调用 start/restart 之前先立状态，确保停旧启新中途失败时回滚必定执行真正 restart！
  GW_RESTARTED=1
  if [[ "$GW_IS_STOPPED" -eq 1 ]]; then
    systemctl --user start "${GATEWAY_SERVICE}.service"
  else
    systemctl --user restart "${GATEWAY_SERVICE}.service"
  fi
else
  systemctl --user reload "${GATEWAY_SERVICE}.service"
  if [[ -n "$EXISTING_GW_HASH" && "$NEW_GW_HASH" != "$EXISTING_GW_HASH" ]]; then
    GW_PENDING_NOTICE=1
  fi
fi

echo "[落笔成章] 正在校验对外网关入口（http://${HEALTH_HOST}:${EFF_PORT}/api/health）..."
GW_OK=0
for _ in $(seq 1 12); do
  if GW_OUT="$(curl -fsS --max-time 3 "http://${HEALTH_HOST}:${EFF_PORT}/api/health" 2>/dev/null)"; then
    if node -e '
      const d = JSON.parse(process.argv[1]);
      if (d.ok !== true || d.app !== "落笔成章" || d.buildId !== process.argv[2]) process.exit(1);
    ' "$GW_OUT" "$NEW_BUILD_ID" 2>/dev/null; then
      echo "$GW_OUT"
      GW_OK=1
      break
    fi
  fi
  sleep 1
done

if [[ "$GW_OK" -ne 1 ]]; then
  echo "[落笔成章] 网关入口校验未命中新版，触发自动回滚！请查看日志：journalctl --user -u ${GATEWAY_SERVICE}.service -n 50" >&2
  exit 1
fi

# 提交前真实网关同源写探针验收（防止健康 200 但浏览器同源登录/保存返回 403）
verify_gateway_same_origin_write "$VERIFY_SAME_ORIGIN"

ACTIVE_SLOT_FINAL="$TARGET_SLOT"
ACTIVE_PORT_FINAL="$TARGET_PORT"
if [[ "$GATEWAY_ONLY_UPGRADE" -eq 1 ]]; then
  ACTIVE_SLOT_FINAL="$CURRENT_SLOT"
  ACTIVE_PORT_FINAL="$OLD_PORT"
fi

# 提交前路径 B 强验收：新网关 MainPID 命令行/哈希 + Send-Q>=2048 + 有效 cgroup 内存护栏 + 活跃槽位护栏
if [[ "$WILL_SWITCH_GATEWAY" -eq 1 ]]; then
  NEW_LIVE_GW_JSON="$(read_unit_node_entry "${GATEWAY_SERVICE}.service")"
  if ! node -e '
    const info = process.argv[1] ? JSON.parse(process.argv[1]) : null;
    const expectedEntry = process.argv[2];
    const expectedHash = process.argv[3];
    if (!info || !info.pid || info.entry !== expectedEntry || info.hash !== expectedHash) {
      console.error(
        `[落笔成章] 网关工件核验失败：MainPID=${info?.pid || 0} 实际=${info?.entry || "空"}（${(info?.hash || "").slice(0, 12)}）期望=${expectedEntry}（${expectedHash.slice(0, 12)}）`
      );
      process.exit(1);
    }
    console.log(`[落笔成章] 网关工件核验通过：MainPID=${info.pid} 工件=${info.entry} sha256=${info.hash.slice(0, 12)}`);
  ' "$NEW_LIVE_GW_JSON" "$NEW_GW_ENTRY" "$NEW_GW_HASH"; then
    exit 1
  fi

  echo "[落笔成章] —— 路径 B（版本化网关升级）提交前运行时护栏强验收 ——"
  verify_service_guardrails \
    "${GATEWAY_SERVICE}.service" \
    "$EFF_PORT" \
    "常驻切换网关" \
    2048 \
    536870912 \
    1073741824 \
    1
  verify_service_guardrails \
    "${SLOT_TEMPLATE_SERVICE}${ACTIVE_SLOT_FINAL}.service" \
    "$ACTIVE_PORT_FINAL" \
    "活跃应用槽位 ${ACTIVE_SLOT_FINAL}" \
    2048 \
    2684354560 \
    3758096384 \
    1
else
  echo "[落笔成章] 网关提示：本次为路径 A 纯切槽，未重启运行中旧网关（不强求旧网关 Send-Q=2048 或新 cgroup 护栏）。"
fi

# 10. 全部健康、同源写与护栏强验收通过：先原子写入网关快照基线与哈希，再正式提交发布状态与开机启动
write_gateway_sha_atomic() {
  local target_file="$1"
  local sha_val="$2"
  local tmp_file="${target_file}.tmp.$$"
  printf '%s\n' "$sha_val" > "$tmp_file"
  mv -f "$tmp_file" "$target_file"
}

if [[ "$GW_RESTARTED" -eq 1 ]]; then
  if [[ -n "$EXISTING_GW_ENTRY" && "$EXISTING_GW_ENTRY" != "$NEW_GW_ENTRY" ]]; then
    write_gateway_env_file "$PREV_GATEWAY_ENV" "$EXISTING_GW_ENTRY" "$EXISTING_GW_BUILD_ID" "$EXISTING_GW_HASH"
  fi
  write_gateway_sha_atomic "${EFF_DATA_DIR}/gateway.sha256" "$NEW_GW_HASH"
elif [[ ! -f "${EFF_DATA_DIR}/gateway.sha256" && -n "$EXISTING_GW_HASH" ]]; then
  write_gateway_sha_atomic "${EFF_DATA_DIR}/gateway.sha256" "$EXISTING_GW_HASH"
fi

DEPLOY_COMMITTED=1
systemctl --user enable "${GATEWAY_SERVICE}.service" >/dev/null 2>&1 || true
systemctl --user enable "${SLOT_TEMPLATE_SERVICE}${ACTIVE_SLOT_FINAL}.service" >/dev/null 2>&1 || true

# 11. 通知老槽位平滑排空：不阻塞发布，老槽位等待进行中的对话、交稿与记忆任务全部落库后自动退出
if [[ "$GATEWAY_ONLY_UPGRADE" -ne 1 && -n "$OLD_SLOT" ]]; then
  if ! is_unit_stopped "${SLOT_TEMPLATE_SERVICE}${OLD_SLOT}.service"; then
    echo "[落笔成章] 已将新流量切至槽位 ${TARGET_SLOT}，正在通知老槽位 ${OLD_SLOT} 优雅排空（进行中的对话与保存不会中断）..."
    systemctl --user stop --no-block "${SLOT_TEMPLATE_SERVICE}${OLD_SLOT}.service" >/dev/null 2>&1 || true
    systemctl --user disable "${SLOT_TEMPLATE_SERVICE}${OLD_SLOT}.service" >/dev/null 2>&1 || true
  fi
fi

# 12. 清理历史快照：明确保护「当前与前一个应用快照 + 当前与前一个网关快照 + 运行中进程引用快照」，额外保留最近 3 个快照
#     通过 stdin 管道传入进程列表，避免 ARG_MAX 超限
(ps -eo args 2>/dev/null || true) | node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const [releasesRoot, dataDir, upstreamFile, activeGwEnv, prevGwEnv, keepBuildId, oldBuildId] = process.argv.slice(1);
  const psOutput = fs.readFileSync(0, "utf8");
  const protectedDirs = new Set();

  const addProtected = (id) => {
    if (typeof id === "string" && id.trim() && !id.includes("/") && !id.includes("..")) {
      protectedDirs.add(id.trim());
    }
  };
  const protectFromEnvFile = (filePath) => {
    if (!filePath || !fs.existsSync(filePath)) return;
    const text = fs.readFileSync(filePath, "utf8");
    for (const m of text.matchAll(/\/\.releases\/([^/\s"'\'']+)\//g)) {
      if (m[1]) addProtected(m[1]);
    }
    const bm = /^GATEWAY_BUILD_ID=(.+)$/m.exec(text);
    if (bm && bm[1]) {
      let val = bm[1].trim();
      if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("\x27") && val.endsWith("\x27"))) {
        try { val = JSON.parse(val); } catch { val = val.slice(1, -1); }
      }
      addProtected(val);
    }
  };

  // 当前与前一个应用快照
  addProtected(keepBuildId);
  addProtected(oldBuildId);
  try {
    const up = JSON.parse(fs.readFileSync(upstreamFile, "utf8"));
    if (up && typeof up.buildId === "string") addProtected(up.buildId);
  } catch {}
  for (const slot of ["a", "b"]) {
    protectFromEnvFile(path.join(dataDir, `slot-${slot}.env`));
  }

  // 当前与前一个网关快照
  protectFromEnvFile(activeGwEnv);
  protectFromEnvFile(prevGwEnv);

  // 所有运行中进程引用的快照
  for (const match of psOutput.matchAll(/\/\.releases\/([^/\s"'\'']+)\//g)) {
    if (match[1]) addProtected(match[1]);
  }

  const entries = fs.readdirSync(releasesRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => {
      const full = path.join(releasesRoot, e.name);
      return { name: e.name, full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const item of entries.slice(3)) {
    if (protectedDirs.has(item.name)) continue;
    fs.rmSync(item.full, { recursive: true, force: true });
  }
' "$RELEASES_ROOT" "$EFF_DATA_DIR" "$UPSTREAM_FILE" "$ACTIVE_GATEWAY_ENV" "$PREV_GATEWAY_ENV" "$NEW_BUILD_ID" "$OLD_BUILD_ID"

if [[ "$GATEWAY_ONLY_UPGRADE" -eq 1 ]]; then
  echo "[落笔成章] 版本化网关升级完成！网关与活跃槽位（${ACTIVE_SLOT_FINAL}）均已运行于构建 ${NEW_BUILD_ID}。"
  echo "[落笔成章] 对外入口：http://${EFF_HOST}:${EFF_PORT}（数据目录：${EFF_DATA_DIR}，受控网关来源：${EFF_GATEWAY_ORIGINS}）"
  echo "[提示] 若当前 .env 仍为 TRUST_GATEWAY_HEADERS=false，核验新网关稳定后可改为 true 并执行一次切槽发布生效。"
else
  echo "[落笔成章] 双槽位不停机发布完成！当前版本：V${NEW_VERSION}（构建：${NEW_BUILD_ID}，活跃槽位：${ACTIVE_SLOT_FINAL}）"
  echo "[落笔成章] 对外入口：http://${EFF_HOST}:${EFF_PORT}（数据目录：${EFF_DATA_DIR}，受控网关来源：${EFF_GATEWAY_ORIGINS}）"
  if [[ "$GW_PENDING_NOTICE" -eq 1 ]]; then
    echo "[提示] 检测到本地切换网关代码有变动，为保护进行中的长对话本次未重启网关；请在低峰维护窗口执行 ./scripts/deploy-linux.sh --reload-gateway 直接基于当前活跃快照应用版本化网关更新。"
  fi
  echo "[提示] 正在写作的员工无需退出，页面顶部将柔和提示有新版本可用，员工方便时点击「保存并更新」即可切换。"
fi
