#!/usr/bin/env bash
#
# yanlan 磁盘空间 / DB 大小只读检查脚本（8.2 阶段 8.2 增量⑥ · 方案 A 运维脚本 + systemd timer）
# ---------------------------------------------------------------------
# 运行位置：fuxia-vps，root（由 yanlan-diskcheck.service 触发，或手动执行）。
# 只读检查，**不清理 / 不扩容 / 不进入 readyz 决策**（8-5 / §11）。
# 检查项：
#   1. 磁盘可用空间：`df -P` 检查 AVATAR_DATA_DIR 所在分区可用百分比（< DISK_MIN_FREE_PCT% → warn）；
#   2. DB 大小：`runuser -u postgres -- psql -d chat_backend -Atqc
#      "SELECT pg_database_size('chat_backend')"`（postgres peer auth，不接触任何 DB 口令，8-5）。
# 超阈值 → journald：systemd 服务捕获 stdout/stderr 进 journald（tag 前缀 `[diskcheck]`），
#   可 `journalctl -u yanlan-diskcheck.service` / `journalctl -t yanlan-diskcheck` 查看。
# 原则：只读 / additive / **fail-open**——检查失败只 warn 不退出非零（只读巡检不触发监控误报，
#   且磁盘水位本就不参与就绪判定 8-5）。
# 可覆盖项（环境变量，非必填）：
#   DISK_CHECK_AVATAR_DIR   头像目录绝对路径（缺省 /opt/yanlan/current/data/avatars）
#   DISK_CHECK_DB_MAX_BYTES DB 大小阈值 bytes（缺省 1 GiB = 1073741824，§13 #6 已确认候选 1GB）
# ---------------------------------------------------------------------
set -uo pipefail

APP=yanlan
DB="chat_backend"
AVATAR_DIR="${DISK_CHECK_AVATAR_DIR:-/opt/${APP}/current/data/avatars}"
DISK_MIN_FREE_PCT=20                     # 磁盘可用空间阈值：< 20% → warn
DB_MAX_BYTES="${DISK_CHECK_DB_MAX_BYTES:-1073741824}"   # DB 大小阈值：> 1 GiB → warn
case "$DB_MAX_BYTES" in
  ''|*[!0-9]*) DB_MAX_BYTES=1073741824 ;;   # 环境覆盖非法 → 回退 1 GiB（fail-open）
esac

log()  { printf '[diskcheck] %s\n' "$*"; }
warn() { printf '[diskcheck][warn] %s\n' "$*" >&2; }

if [ "$(id -u)" -ne 0 ]; then
  warn "非 root 运行（磁盘检查可用，DB 大小需 runuser postgres；继续只读检查）"
fi

# ── 1. 磁盘可用空间（AVATAR_DATA_DIR 所在分区）────────────────────
# AVATAR_DATA_DIR 缺省 `./data/avatars`（生产 = /opt/yanlan/current/data/avatars，7.1）。
# 目录可能尚不存在（avatar 业务上线前）：沿路径向上找最近存在的祖先，取其挂载分区。
check_target="$AVATAR_DIR"
while [ ! -d "$check_target" ] && [ "$check_target" != "/" ]; do
  check_target="$(dirname "$check_target")"
done

if ! df_line="$(df -P "$check_target" 2>/dev/null | sed -n 2p)" || [ -z "${df_line:-}" ]; then
  warn "df 检查失败或无数据（target=${check_target}）——跳过磁盘检查"
else
  # POSIX -P 输出：Filesystem 1024-blocks Used Available Capacity Mounted on
  # 第六字段 mount 接收该行剩余部分（含空格挂载点的保守处理）。
  read -r _fs _total _used _avail _cap mount <<< "$df_line"
  if [ -n "${_total:-}" ] && [ "$_total" -gt 0 ]; then
    avail_pct=$((_avail * 100 / _total))
  else
    # 兜底：从 Capacity 列（"50%"）反推可用百分比（缺省 0% 避免未定义变量）
    used_pct="${_cap:-0%}"
    used_pct="${used_pct%\%}"
    avail_pct=$((100 - used_pct))
  fi
  log "disk check target=${check_target} mount=${mount:-?} total_KB=${_total:-?} avail_KB=${_avail:-?} avail_pct=${avail_pct:-?}"
  if [ "$avail_pct" -lt "$DISK_MIN_FREE_PCT" ]; then
    warn "磁盘可用空间不足：${avail_pct}% < ${DISK_MIN_FREE_PCT}%（target=${check_target} mount=${mount}）——只报告，不清理"
  else
    log "磁盘可用空间充足：${avail_pct}% >= ${DISK_MIN_FREE_PCT}%"
  fi
fi

# ── 2. DB 大小（postgres peer auth，不接触口令）──────────────────
if command -v runuser >/dev/null 2>&1 && command -v psql >/dev/null 2>&1; then
  db_bytes="$(runuser -u postgres -- psql -d "$DB" -Atqc "SELECT pg_database_size('${DB}')" 2>/dev/null)"
  case "${db_bytes:-}" in
    ''|*[!0-9]*)
      warn "DB 大小查询返回非数字（db=${DB}，read-only）——跳过阈值判断"
      ;;
    *)
      if [ "$db_bytes" -gt "$DB_MAX_BYTES" ]; then
        warn "数据库大小超阈值：${db_bytes} bytes > ${DB_MAX_BYTES}（db=${DB}）——只报告，不清理"
      else
        log "数据库大小正常：${db_bytes} bytes <= ${DB_MAX_BYTES}（db=${DB}）"
      fi
      ;;
  esac
else
  warn "缺少 runuser/psql ——跳过 DB 大小检查"
fi

log "disk check done"
exit 0   # fail-open：只读巡检，任何失败已 warn，不退非零（不参与 readyz 8-5）
