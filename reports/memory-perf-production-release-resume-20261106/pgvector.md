# 后续模块核验：PASS（历史 NO-GO 已解除）

已安装官方 PGDG 签名渠道的 `postgresql-16-pgvector=0.8.7-1.pgdg22.04+1`。先验证官方 InRelease 签名、签名索引和二进制哈希，再核对依赖与 hook。Noble 构建需要更新 LLVM，已拒绝；Jammy 构建的声明依赖与本机 PG16/LLVM17 满足，且同版本服务器二进制的私有隔离实例上已实际验证 ABI、JIT、HNSW、IVFFlat 和事务回滚。不是绕过 dpkg 依赖强装。

包 SHA256：`57cfb7332d21d96605d14c40131628742fc01005e2bac0051574f31166f8a19d`。APT 仅新增此包，不添加持久软件源、不更新 PostgreSQL 主包；needrestart 仅本次受控调用暂停，安装后原运行服务 PID 与 PG 二进制不变。真实备份恢复已在安装前完成。

见 `evidence/pgdg-reviewed-module.json`、`evidence/production-post-module.json`。安装模块不等于生产 CREATE EXTENSION 或业务迁移已经执行；后者在完整发布门禁通过后已执行，见实际发布回执。

---
以下保留第一次检查的历史记录，不代表当前模块状态。

# pgvector 包安全：FAIL

## 已执行的无生产写入检查

- 实际实例 PG 16.15、Ubuntu noble amd64；已安装 PG16 主包候选版本不变。
- 现有可信 APT 元数据仅提供 `postgresql-16-pgvector=0.6.0-1`。未添加源、未 apt update、未安装。
- `apt-get -s --no-install-recommends --no-remove --no-upgrade install postgresql-16-pgvector=0.6.0-1` 返回 0；只新增一个包，0 升级、0 删除。不能仅凭此认定共享实例安全。
- Ubuntu archive InRelease 使用现有 archive keyring 验签成功；已解压 Packages 的 SHA256 与签名 Release 一致；下载的公开 deb SHA256 与该索引一致。证据见 `evidence/pgvector-package.json`。
- 公开包仅下载至临时目录。control 只有 control/md5sums，无 preinst/postinst/prerm/postrm/triggers；未执行包代码。包内 changelog 最新条目为 2024-02-09 的 0.6.0-1，没有本次漏洞回补记录。
- dpkg audit 无异常，apt daily 两单元 inactive；unattended-upgrades 运行不等于正在升级。全局 needrestart/hook 执行链没有获得可安装认证，在安全门禁失败后不继续安装演练。

## 安全阻断与证据边界

[pgvector 官方 0.8.2 公告](https://www.postgresql.org/about/news/pgvector-082-released-3245/) 确认 CVE-2026-3172：并行 HNSW 建索引可发生缓冲区溢出，导致其他关系数据泄露或数据库崩溃。[Ubuntu CVE 记录](https://ubuntu.com/security/CVE-2026-3172) 将 0.6.0–0.8.1 列为受影响范围，noble 尚待评估。

不是单凭版本号排除发行版回补：本次核验了确切包哈希、2024 年 changelog 与现有源候选，未建立此二进制已回补的可信证据。没有运行漏洞验证或攻击共享实例。没有将“尚未安装”说成当前生产已暴露该漏洞；阻断的是引入此模块的计划。

[上游 changelog](https://github.com/pgvector/pgvector/blob/master/CHANGELOG.md) 还列有 2026-10-01 的 0.8.7 IVFFlat 修复。因此仅换成 0.8.2 不是完整安全结论。后续应冻结经当前公告审查的 PG16 修复包，并重新核对签名、依赖、脚本、ABI、备份和共享实例影响。

当前可信源内没有建立安全候选；这不代表互联网不存在其他官方渠道。新源/构建不在本次已审安装计划内，不能临时偷换。禁用并行索引也未被当成充分修复或绕过门禁。
