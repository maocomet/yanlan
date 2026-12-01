# 运维修复与发布保留参考笔记（脱敏）

本笔记记录 2026-12-01 CC VPS 维护中落地的两类轻量运维脚本设计模式（仅作架构与审计参考，不含真实主机路径、数据库名或凭据）。

## 1. 多组件运行版本探测与原子回执模式

此前备份脚本因直接读取单一目录标记文件 `DEPLOYED_COMMIT`，在构建流程不再生成该文件时导致连续回执失败，且误将“标记读取失败”掩盖为整次备份失败。修复方案采用以下四层防线：

1. **真实运行时解析优先**：通过 `systemd` D-Bus/Unix socket 查询后端、前端、独立 Worker 各自生效的 `WorkingDirectory` 与 `ExecStart`，正则提取 40 位十六进制 Git SHA，并交叉核对符号链接与可选部署标记文件；三者分开记录，不相互覆盖或猜测。
2. **结果分离与可诊断退出码**：在 `receipt.json` 中显式区分 `backup_data_ok`（dump 与归档校验通过）与 `version_metadata_ok`（版本元数据完整）；元数据缺失时不伪造 SHA，先原子落盘回执，再以非零码（`2`）退出以保留告警信号。
3. **原子落盘**：使用同目录临时文件 `os.open(..., 0o600)` + `flush()` + `os.fsync()` + `os.replace()` 写入回执。
4. **安全隔离恢复验证**：动态查询活库迁移与表数量作为参照，在 `try / finally` 内创建带 PID 后缀的临时测试库和 `0700` 临时解包目录，完成 `pg_restore --exit-on-error`、核心表计数核对与私有目录解包检查后强制 `dropdb --if-exists` 与 `shutil.rmtree`，确保零临时残留。支持 `--verify-existing` 对既有未写回执的备份补做校验并显式标注 `reconstructed: true`。

## 2. 安全防增长清理门禁（`prune-releases` 模式）

为防止历史构建目录再次无限增长同时杜绝误删线上或回滚资产，设计原则如下：

- **默认干跑（`--dry-run`）**：必须显式 `--apply` 才允许删除。
- **排他锁**：使用 `flock` 防止并发裁剪与部署冲突。
- **备份安全门禁**：若 48 小时内无 `backup_data_ok=true && archive_readable=true` 的有效 `receipt.json`，直接拒绝 `--apply`。
- **实时引用白名单**：动态扫描 `/proc/*/cwd` 与 `/proc/*/exe`、所有已加载/失败服务单元的 `WorkingDirectory`/`ExecStart`、当前符号链接、回退目录、`PINNED_RELEASES` 固定基线清单、独立 Worker 最近 3 个版本及前后端各自最近 4 个版本；非 40 位 SHA 目录一律保留不做自动删除。
