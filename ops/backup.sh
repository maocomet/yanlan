#!/usr/bin/env bash
#
# yanlan 数据库正式备份脚本（4.11 §七 / §九 / §十）
# ---------------------------------------------------------------------
# 运行位置：fuxia-vps，root（由 yanlan-backup.service 触发，或手动执行）。
# 仅备份 PostgreSQL 库：chat_backend
# 格式：pg_dump -Fc（自定义格式，本阶段正式主备份格式，禁止 plain SQL）
# 输出：/var/backups/yanlan/chat_backend-YYYYMMDDTHHMMSSZ.dump（UTC 时间戳）
# 流程：preflight → 建 .partial → pg_dump -Fc → pg_restore --list 验证
#       → 原子 rename（.partial → .dump）→ chown root:root → retention（14 天）
# 认证：runuser -u postgres（peer auth），备份路径不接触任何 DB 口令（§八）。
# .partial 由 root shell 以 stdout 重定向创建（umask 077 → 0600），
#   与最终 .dump 同目录，rename 为同文件系统原子操作；
#   postgres 无需对备份目录写权限（备份根目录保持 root-only）。
# 原则：additive / reversible / fail closed；不修改 PG 配置；不停 PG；
#       不影响正式库；失败不产生有效 .dump。
# ---------------------------------------------------------------------
set -euo pipefail
umask 077                     # 重定向创建的 .partial 默认 0600（仅 root 可读）

APP=yanlan
DB="chat_backend"
BACKUP_ROOT="/var/backups/${APP}"
NAME_PREFIX="chat_backend"
RETENTION_DAYS=14                        # 保留 14 天（find -mtime +N 删除超过 N 天前的正式备份）
UPLOADS_DIR="/opt/${APP}/current/data/uploads"

log()  { printf '[backup] %s\n' "$*"; }
warn() { printf '[backup][warn] %s\n' "$*" >&2; }
die()  { printf '[backup][FAIL] %s\n' "$*" >&2; exit 1; }

# ── preflight（fail closed）────────────────────────────────
[ "$(id -u)" -eq 0 ] || die "必须 root 运行（写 $BACKUP_ROOT + runuser postgres）"
[ -d "$BACKUP_ROOT" ] || die "备份目录不存在: $BACKUP_ROOT"
command -v runuser   >/dev/null || die "缺少 runuser（util-linux）"
command -v pg_dump   >/dev/null || die "缺少 pg_dump"
command -v pg_restore >/dev/null || die "缺少 pg_restore"
command -v psql      >/dev/null || die "缺少 psql"

# 清理历史遗留的 .partial（如被 SIGKILL 打断的旧运行），仅限本目录本命名模式
while IFS= read -r -d '' f; do
  warn "清理陈旧 partial: ${f}"
  rm -f -- "$f"
done < <(find "$BACKUP_ROOT" -maxdepth 1 -type f -name "${NAME_PREFIX}-*.partial" -mmin +60 -print0 2>/dev/null || true)

# 正式库可达预检（只读 SELECT 1；失败不产生备份）
runuser -u postgres -- psql -d "$DB" -Atqc "SELECT 1" >/dev/null 2>&1 \
  || die "正式库 $DB 不可达（预检失败，中止）"

# 时间戳（UTC，Z 后缀准确）；同秒冲突由“已存在文件名加序号”兜底
TS="$(date -u +%Y%m%dT%H%M%SZ)"
PARTIAL=""
cleanup() { [ -n "$PARTIAL" ] && rm -f -- "$PARTIAL" >/dev/null 2>&1 || true; }
trap cleanup EXIT

log "backup start db=${DB} ts=${TS}"

# ── 1. pg_dump -Fc → .partial（root shell 重定向创建，与最终同目录）──
PARTIAL="${BACKUP_ROOT}/${NAME_PREFIX}-${TS}.partial"
log "pg_dump -Fc -> ${PARTIAL}"
runuser -u postgres -- pg_dump -Fc "$DB" > "$PARTIAL" \
  || die "pg_dump 失败（未产生有效 .dump，partial 已清理）"

# ── 2. 完整性校验：dump 可解析（§九）─────────────────────
pg_restore --list "$PARTIAL" >/dev/null \
  || die "pg_restore --list 校验失败（不标记为有效备份，partial 已清理）"
log "pg_restore --list 校验通过"

# ── 3. 原子 rename → 最终文件名（避免同秒覆盖）─────────────
FINAL="${BACKUP_ROOT}/${NAME_PREFIX}-${TS}.dump"
if [ -e "$FINAL" ]; then
  n=2
  while [ -e "${BACKUP_ROOT}/${NAME_PREFIX}-${TS}-${n}.dump" ]; do n=$((n + 1)); done
  FINAL="${BACKUP_ROOT}/${NAME_PREFIX}-${TS}-${n}.dump"
  log "目标文件名已存在，改用: ${FINAL}"
fi
mv "$PARTIAL" "$FINAL"      # 同文件系统 → 原子 rename
PARTIAL=""                  # 已成功落盘，trap 不再清理
chown root:root "$FINAL"    # 备份文件归 root 管理
chmod 0600 "$FINAL"         # 仅 root 可读（dump 含业务数据）

SIZE="$(stat -c %s "$FINAL")"
SHA="$(sha256sum "$FINAL" | awk '{print $1}')"
log "backup created file=${FINAL} size=${SIZE} bytes sha256=${SHA}"

# ── 4. retention（§十）─────────────────────────────────────
# 删除范围严格限制：BACKUP_ROOT 顶层 + 仅匹配 chat_backend-*.dump + 超期。
# 禁止 find /var/backups -delete / rm -rf / 宽泛 wildcard。
# retention 失败只 warn（保留多余备份，不影响本次已成功备份）。
OLD_COUNT=0
while IFS= read -r -d '' f; do
  OLD_COUNT=$((OLD_COUNT + 1))
  log "retention remove (older than ${RETENTION_DAYS}d): ${f}"
  if rm -f -- "$f"; then log "retention removed: ${f}"; else warn "retention 删除失败: ${f}（保留多余备份）"; fi
done < <(find "$BACKUP_ROOT" -maxdepth 1 -type f -name "${NAME_PREFIX}-*.dump" -mtime "+${RETENTION_DAYS}" -print0 2>/dev/null || true)
if [ "$OLD_COUNT" -gt 0 ]; then
  log "retention summary: removed ${OLD_COUNT} backup(s) older than ${RETENTION_DAYS}d"
else
  log "retention summary: none-to-remove"
fi

# ── 5. 头像 / uploads（§十八）──────────────────────────────
# 第四关尚未实现 Avatar 文件业务：若正式路径无 upload 数据则如实报告，
# 不制造假业务数据。未来出现真实数据时在此接 tar 增量备份（--listed-incremental）。
if [ -d "$UPLOADS_DIR" ]; then
  UPLOAD_COUNT="$(find "$UPLOADS_DIR" -type f 2>/dev/null | wc -l | tr -d '[:space:]')"
  if [ "${UPLOAD_COUNT:-0}" -gt 0 ]; then
    warn "uploads 目录含 ${UPLOAD_COUNT} 个文件（当前阶段未实现 Avatar 业务，待后续接入 tar 备份）"
  else
    log "uploads 目录存在但为空（无业务数据，不制造假备份）"
  fi
else
  log "uploads 目录不存在（当前无正式 upload 业务数据）"
fi

log "backup success db=${DB} file=${FINAL}"
exit 0
