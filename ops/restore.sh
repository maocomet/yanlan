#!/usr/bin/env bash
#
# yanlan 恢复演练脚本（4.11 §十三 / §十四 / §十五 / §十七）
# ---------------------------------------------------------------------
# 运行位置：fuxia-vps，root。
# 安全边界（§十三）：默认拒绝 production DB。唯一允许的恢复目标硬编码为
#   chat_backend_restore_test，不接受任意数据库名 / 环境覆盖。恢复永不写入
#   chat_backend（production）与 chat_backend_test（常规测试库）。
#
# 用法：
#   ops/restore.sh <dump>       将 dump 恢复到 chat_backend_restore_test（自动 CREATE）
#   ops/restore.sh --drop       删除 chat_backend_restore_test（验收后清理，仅限该库）
#   ops/restore.sh --status     只读输出三库状态（§十五 前检）
#
# 流程（<dump>）：guard → 确认目标不存在（存在则 STOP，不自动 DROP）→
#   CREATE DATABASE chat_backend_restore_test → pg_restore --no-owner → 23 表 sanity。
# 认证：runuser -u postgres（peer auth），不接触任何 DB 口令（§八）。
# 原则：additive / reversible / fail closed；不碰 production；不停 PG。
# ---------------------------------------------------------------------
set -euo pipefail

APP=yanlan
readonly TARGET_DB="chat_backend_restore_test"   # 唯一允许的恢复目标
readonly PROD_DB="chat_backend"                   # 永不写入
readonly REGULAR_TEST_DB="chat_backend_test"      # 永不写入

log() { printf '[restore] %s\n' "$*"; }
die() { printf '[restore][FAIL] %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "必须 root 运行（runuser postgres）"
command -v runuser >/dev/null || die "缺少 runuser（util-linux）"
command -v psql >/dev/null || die "缺少 psql"
command -v createdb >/dev/null || die "缺少 createdb"
command -v pg_restore >/dev/null || die "缺少 pg_restore"

psql_pg() { runuser -u postgres -- psql -Atqc "$1"; }

# ── 只读状态（§十五 前检）────────────────────────────────
status() {
  log "数据库状态（prod=${PROD_DB} / regular_test=${REGULAR_TEST_DB} / target=${TARGET_DB}）:"
  runuser -u postgres -- psql -Atqc \
    "SELECT datname FROM pg_database WHERE datname IN ('${PROD_DB}','${REGULAR_TEST_DB}','${TARGET_DB}') ORDER BY datname;"
}

case "${1:-}" in
  --status)
    status
    exit 0
    ;;
  --drop)
    # 仅允许删除 chat_backend_restore_test（§十七：本阶段预设计的临时演练资源清理，
    # 不 generalized 成任意 DROP DATABASE）。
    EXISTS="$(psql_pg "SELECT count(*) FROM pg_database WHERE datname='${TARGET_DB}';" | tr -d '[:space:]')"
    if [ "${EXISTS:-0}" = "0" ]; then
      log "目标不存在，无需删除: ${TARGET_DB}"
      exit 0
    fi
    log "删除临时演练库: ${TARGET_DB}"
    runuser -u postgres -- psql -c "DROP DATABASE \"${TARGET_DB}\";"
    REMAIN="$(psql_pg "SELECT count(*) FROM pg_database WHERE datname='${TARGET_DB}';" | tr -d '[:space:]')"
    [ "${REMAIN:-1}" = "0" ] || die "删除失败：${TARGET_DB} 仍存在"
    log "已删除并确认不存在: ${TARGET_DB}"
    exit 0
    ;;
esac

[ $# -eq 1 ] || die "用法: $0 <dump> | --drop | --status"
DUMP="$1"

# ── 安全 guard（§十三）────────────────────────────────────
# 目标库是硬编码常量；禁止任何环境覆盖，防止操作者“别输错”进入 production。
if [ -n "${TARGET_DB_OVERRIDE:-}" ]; then
  die "禁止通过 TARGET_DB_OVERRIDE 覆盖恢复目标（默认拒绝 production DB）"
fi
[ "$TARGET_DB" = "chat_backend_restore_test" ] || die "TARGET_DB 必须等于 chat_backend_restore_test"

# dump 预检
[ -f "$DUMP" ] || die "dump 文件不存在: $DUMP"
[ -s "$DUMP" ] || die "dump 文件为空: $DUMP"
pg_restore --list "$DUMP" >/dev/null || die "dump 不可解析（pg_restore --list 失败）: $DUMP"

# 前检：目标不存在（§十五）。存在则 STOP，不自动 DROP（属前次失败遗留时须人工判断）。
EXISTS="$(psql_pg "SELECT count(*) FROM pg_database WHERE datname='${TARGET_DB}';" | tr -d '[:space:]')"
[ "${EXISTS:-1}" = "0" ] || die "恢复目标已存在: ${TARGET_DB} —— 属前次遗留，须人工判断后清理（禁止自动 DROP），STOP"

# ── 建临时库 + restore ─────────────────────────────────────
log "CREATE DATABASE ${TARGET_DB} (owner=chat_backend)"
runuser -u postgres -- createdb -O chat_backend "$TARGET_DB" \
  || die "createdb ${TARGET_DB} 失败"

log "pg_restore -> ${TARGET_DB}"
# dump 为 root:root 0600，pg_restore 以 postgres 运行；用 stdin 重定向由 root shell
# 打开文件、pg_restore 从已打开 fd 读取（fd 权限不要求路径权限），避免口令/提权。
runuser -u postgres -- pg_restore --no-owner --no-privileges -d "$TARGET_DB" < "$DUMP" \
  || die "pg_restore 失败（保留 dump 与 ${TARGET_DB} 状态，STOP，不碰 production）"

# ── 轻量 sanity：23 张业务表（§十六-A；migration 元数据在 drizzle schema 单独计）──
COUNT="$(runuser -u postgres -- psql -d "$TARGET_DB" -Atqc \
  "SELECT count(*) FROM pg_tables WHERE schemaname='public';" | tr -d '[:space:]')"
log "restore 后 public schema 业务表数: ${COUNT:-0}"
[ "${COUNT:-0}" = "23" ] || die "恢复后业务表数不为 23（实际 ${COUNT:-0}），restore 校验失败"

log "restore success dump=${DUMP} target=${TARGET_DB}"
log "下一步：人工/脚本验证 schema / row count / 关键约束（见完成报告 §十六），验证通过后执行 ops/restore.sh --drop 清理"
exit 0
