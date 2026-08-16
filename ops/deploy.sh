#!/usr/bin/env bash
#
# yanlan 原子发布脚本（4.10 §十三）
# ---------------------------------------------------------------------
# 运行位置：fuxia-vps（root）。不在本地开发机执行。
#
# 用法：
#   ops/deploy.sh <artifacts.tar.gz>   # 从一个 tar.gz 产物包发布
#   ops/deploy.sh <staged-dir>         # 从一个已 staging 的目录发布
#
# 产物包必须只含运行所需（§八）：
#   dist/  package.json  package-lock.json  scripts/  drizzle/
# 禁止带入：.git  .env*  src/  tests/  真 Secret  无关大文件
#
# 流程（§三/§十三）：
#   建新 release → 解包/移入 → npm ci --omit=dev → preflight 校验 →
#   记录 previous current → 原子切 current → restart yanlan →
#   healthz/readyz → 失败则切回 previous → restart → verify
#
# 原则：additive / reversible / atomic；不 rm 旧 release；不做 DB rollback。
# ---------------------------------------------------------------------
set -euo pipefail

APP=yanlan
RELEASE_ROOT=/opt/${APP}/releases
CURRENT=/opt/${APP}/current
ENV_FILE=/etc/${APP}.env
UNIT_FILE=/etc/systemd/system/${APP}.service
NODE_BIN=/opt/${APP}/runtime/node/bin/node
NPM_BIN=/opt/${APP}/runtime/node/bin/npm
PORT=4000
HEALTHZ_URL="http://127.0.0.1:${PORT}/healthz"
READYZ_URL="http://127.0.0.1:${PORT}/readyz"

# 颜色（仅 tty 时）
if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'; C_CYA=$'\033[36m'; C_OFF=$'\033[0m'
else
  C_RED=""; C_GRN=""; C_YEL=""; C_CYA=""; C_OFF=""
fi
log()  { printf '%s[deploy]%s %s\n' "$C_CYA" "$C_OFF" "$*"; }
ok()   { printf '%s[ ok ]%s %s\n' "$C_GRN" "$C_OFF" "$*"; }
warn() { printf '%s[warn]%s %s\n' "$C_YEL" "$C_OFF" "$*"; }
die()  { printf '%s[FAIL]%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }

# ── 前置检查 ──────────────────────────────────────────────
[ "$(id -u)" -eq 0 ] || die "必须 root 运行（写 /opt/yanlan + systemctl）"
[ $# -eq 1 ] || die "用法: $0 <artifacts.tar.gz | staged-dir>"
SRC="$1"
[ -e "$SRC" ] || die "产物源不存在: $SRC"

[ -x "$NODE_BIN" ] || die "Node 22 运行时缺失: $NODE_BIN（先装 /opt/yanlan/runtime/node）"
[ -f "$ENV_FILE" ] || die "缺少 $ENV_FILE（root:root 0600）"
[ -f "$UNIT_FILE" ] || die "缺少 $UNIT_FILE（先安装 ops/yanlan.service）"
[ -f "$CURRENT/dist/server/index.js" ] || warn "current 尚无有效 dist 入口（首次部署允许）"

# 产物内容完整性检查（防 .git/ 目录、.env*、Secret 混入；.gitkeep 占位文件不算）
forbidden=0
for pat in '.git/' '.env' 'npm-install'; do
  if tar tzf "$SRC" 2>/dev/null | grep -qE "(^|/)$pat" || \
     find "$SRC" -name "$pat" -print -quit 2>/dev/null | grep -q .; then
    warn "产物含禁止项: $pat"
    forbidden=1
  fi
done
[ "$forbidden" -eq 0 ] || die "产物包含 .git/.env 等禁止项，终止"

# ── 1. 建新 release ───────────────────────────────────────
TS="$(date +%Y%m%dT%H%M%S)"
RELEASE_DIR="${RELEASE_ROOT}/${TS}"
log "创建 release: ${RELEASE_DIR}"
install -d -o root -g root -m 0755 "$RELEASE_DIR"

if [ -f "$SRC" ]; then
  tar xzf "$SRC" -C "$RELEASE_DIR"
else
  # 目录：rsync 排除点文件 / node_modules / src / tests
  rsync -a --exclude='.git' --exclude='.env*' --exclude='node_modules' \
        --exclude='src' --exclude='tests' --exclude='reports' \
        "$SRC/" "$RELEASE_DIR/"
fi

[ -f "$RELEASE_DIR/package.json" ]        || die "release 缺 package.json"
[ -f "$RELEASE_DIR/package-lock.json" ]   || die "release 缺 package-lock.json"
[ -f "$RELEASE_DIR/dist/server/index.js" ]|| die "release 缺 dist/server/index.js（先本地 npm run build）"

# ── 2. 安装 production dependencies ───────────────────────
log "安装 production dependencies (npm ci --omit=dev)"
(
  cd "$RELEASE_DIR"
  PATH="/opt/${APP}/runtime/node/bin:$PATH" "$NPM_BIN" ci --omit=dev --no-audit --no-fund
)

# ── 3. preflight（轻量）───────────────────────────────────
# 注意：dist/server/index.js 是"可执行入口"（顶层 await listen），
# 绝不能 import() 探测——那会真的启动服务占端口。只做存在性/完整性检查。
log "preflight 校验"
[ -s "$RELEASE_DIR/dist/server/index.js" ] || die "dist/server/index.js 缺失或为空"
[ -d "$RELEASE_DIR/node_modules" ] || die "node_modules 缺失"
"$NODE_BIN" -e "require('module').isBuiltin('node:http')" >/dev/null 2>&1 \
  || true  # 仅确认 node 可执行（软性，失败不阻塞）

# ── 4. 原子切换 current ───────────────────────────────────
PREVIOUS="$(readlink "$CURRENT" 2>/dev/null || true)"
log "previous current -> ${PREVIOUS:-<none>}"
log "原子切换 current -> ${RELEASE_DIR}"
ln -s "$RELEASE_DIR" "${CURRENT}.tmp.$$"
mv -Tf "${CURRENT}.tmp.$$" "$CURRENT"
readlink -f "$CURRENT" >/dev/null || die "current 软链异常"

# ── 5. 启动 + health check ────────────────────────────────
restart_and_check() {
  local target="$1"
  systemctl restart ${APP}.service
  for i in $(seq 1 20); do
    if curl -fsS "$HEALTHZ_URL" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

if restart_and_check "$RELEASE_DIR"; then
  ok "deploy 成功: current=$RELEASE_DIR"
  # healthz 是部署门禁（进程存活）；readyz 依赖配置完整（Secret 未配时 503 属预期，
  # 不阻塞部署；Secret 装配后 readyz 应转 200）
  if curl -fsS "$READYZ_URL" >/dev/null 2>&1; then
    ok "readyz 200（127.0.0.1:$PORT）"
  else
    warn "readyz 非 200（多为 AUTH_TOKEN/SECRET_MASTER_KEY 未装配，待 Secret 门禁后复核）"
  fi
else
  # ── 6. 失败回滚 ─────────────────────────────────────────
  if [ -n "$PREVIOUS" ]; then
    warn "新 release 未通过 health check，切回 previous: $PREVIOUS"
    ln -s "$PREVIOUS" "${CURRENT}.tmp.$$"
    mv -Tf "${CURRENT}.tmp.$$" "$CURRENT"
    if restart_and_check "$PREVIOUS"; then
      ok "已回滚并恢复 previous health"
    else
      die "回滚后 previous 也未通过 health check！请立即人工介入（journalctl -u yanlan）"
    fi
  else
    die "首次部署失败且无 previous 可回滚；新 release 保留于 $RELEASE_DIR 待查"
  fi
  die "deploy 失败（已回滚到 $PREVIOUS）"
fi

log "完成。旧 release 保留于 ${PREVIOUS:-<none>}（不删除）。"
log "验证: systemctl is-active yanlan.service; journalctl -u yanlan -n 50 --no-pager"
