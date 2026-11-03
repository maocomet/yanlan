> 后续额度设置页Unix传输热修复已更新后端至60a4b0b，前端/Worker仍101ca5d；详见 [quota-unix-hotfix-20261027.md](quota-unix-hotfix-20261027.md)。

# Claude P 额度与 Android FCM 受控发布报告

北京时间 2026-10-27。用户已明确批准上一份上线准备清单；只修改 Yanlan 自有服务，未改网络入口或独立 Claude 服务。私人证据保存在 CC root 私有运维目录，Git 仅包含脱敏收据。

## 实际发布版本

| 项目 | 结果 |
| --- | --- |
| 正式纸页前端、后端、自有 Worker | **101ca5d16d54ddeed537d4a85dd42e14b7d501e5** |
| 业务/测试代码的完整 CI 快照 | a1910ded1998bdc5b8f218711bbdbefeb87f5f76，CI **40417958386 成功**，168 文件 / 1665 测试 |
| 101ca5d 与上述 CI 快照 | 仅文档变化，已比较业务、UI、迁移、依赖和原测试/脚本无差异 |
| 独立额度续期脚本 | 86ccbc0 添加、df7065b 降低闲时开销；已安装文件与 Git 一致 |
| 新增续期测试纳入 CI | 3446c4d；本地 12 项通过，完整复跑 CI **40443685717 成功**（3446c4d） |
| 正式迁移账本 | 33 条，已增量执行 **0031 / 0032** |
| 固定 Claude CLI | 原 **2.1.280** 路径/版本保留，未全局升级 |
| Android | 保持现有 Preview 3，未重新构建、换签名或清理手机数据 |

实际服务进程的工作目录、BUILD_ID / Worker version 与上述构建一致，前端资源版本吻合；三个自有服务 active，ready/health 通过。原共享 current 指向未改。miao 正式入口可访问；health 中遗留 production_entry_switched=false 是原有固定展示字段，不作为本次构建判断依据。

## 备份、恢复及迁移

1. 通过数据库创建门槛锁、数据库运行状态与 Worker active_runs 复核空闲；有一次安全门槛拒绝切换，没有越过门槛，复核空闲后才重新执行。
2. 仅短暂停止自有后端/Worker；备份正式数据库、附件/头像、Skill/记忆持久化、配置、旧构建和自有 Worker 状态。root 私有存放，另保存新增 Firebase 源凭据。未输出私钥、聊天、记忆或原生 Session 内容。
3. **真实正式备份已实际恢复**至限制 CONNECT 的隔离数据库及 root 私有文件目录，完整表/序列指纹一致、约束有效，**866 个文件内容哈希核对通过**；不是用虚构演练冒充正式恢复。未向隔离副本启动真实 Runtime 或调度器、未用私有数据运行模型测试。
4. 对恢复副本先升级 0031/0032，原有数据投影不变；应用角色 SELECT/INSERT/UPDATE 零行事务验证通过。新构建的只读降级拒绝写入、保持鉴权和全部数据指纹，再升级幂等通过。
5. 生产增量迁移后，再以**实际后端服务身份**连接，验证全部四张新增表的实际读/写权限；未出现 SQLSTATE 42501。保留所有旧/新记录，不执行 down migration 或恢复旧库覆盖生产。
6. 恢复验证完成后先部署两个功能关闭的候选，再逐项启用。保护服务的 PID、状态和工作目录与发布前一致。

备份为同机私有备份，**没有异地副本**，不能承诺抵抗整机丢失。私有收据及完整回退脚本位于 `/var/lib/yanlan-quota-fcm-release-20261027/`，仅 root 可读；真实备份目录指向在其中 latest-backup.json，不提交 Git。

## 额度：已取得真实数据，无需本次重新登录

- 独立额度文件与聊天账号相同由用户确认，仍启用账号 pin；独立授权失败不会回退使用聊天 Token。
- 官方 `auth status` 显示 logged-in，但实测没有续期。随后在独立 profile 启动官方 `/usage` 本地命令（无普通模型提示、工具/MCP 禁用）完成自动续期，**没有要求用户登录**。
- 续期后真实只读请求返回 **HTTP 200**，可获得 five_hour、seven_day 真实百分比及重置时间；正式新 Worker 的受保护 `/v1/quota` 也 available=true、stale=false。额度有缓存和去重，不能把发布时百分比当固定值，也不补造独立 Opus 限额。
- RikkaHub main 的 quota reader 直接读取其 CLI 使用的 `.credentials.json`，自身没有 OAuth refresh 实现；檐岚的独立 profile 不能假定会随正式聊天一起刷新。
- 新增 **yanlan-quota-auth-renew.timer**：每分钟检查一次，仅剩余不超过五分钟才启动固定官方 CLI；单写入锁、每小时最多三次、三分钟退避、25 秒 CLI/40 秒 unit 时限、输出丢弃、只记录固定状态码。未临近过期时不读大型 CLI；真正启动前才流式核对固定二进制 SHA。
- 续期子进程只继承既有必要代理和基本路径，**不继承聊天 Token、API Key 或工具 Token**。profile、文件权限和账号 pin 前后均检查，不覆盖正式聊天凭据。
- 真实“已过期→自动续期→HTTP200”已验证；新 timer 的 not_due 路径及服务退出成功已验证。**还没有等待数小时观察第一次自动到期触发**。refresh credential 撤销/失效、上游认证故障或 CLI 行为变化时，可能仍需独立重新授权，不能承诺永不过期。

## FCM：服务端已启用，手机投递尚待验收

- 只给后端使用 systemd LoadCredential 挂载，原 root 文件仍 0600、父目录仍 0700；没有 chmod 放开 /root，也没有将私钥放入 Git、APK、Android 构建 Secrets、普通日志或 Worker。
- 官方 Admin SDK 已成功兑换短期 Google OAuth 凭据；又进入后端自己的 mount namespace，**以真实服务用户验证 ADC 成功**。一次独立检查命令因 namespace 中相对模块解析失败，改用封存产物的绝对路径重验通过；不是忽略凭据失败。
- ANDROID_PUSH_ENABLED 已开；设备注册、已读状态、持久化 outbox、重试/去重、Token 撤销与事件接口已运行。私有接口未授权请求均为 401。
- 未调用模型制造推送，也没有越过鉴权代替用户注册设备或发送测试消息。检查时 **注册设备 0、FCM accepted 0、failed 0**；因此尚不能声称真实 FCM 请求获接受、手机接收、系统展示或点击跳转通过。
- 后端只对符合条件、已完成且已入库的新消息建通知事件；历史同步不补发，无需模型二次生成。PWA 不新增 Web Push。
- 最近上线日志中的 10 条 error-level 记录全部是本轮预期未授权探针产生的 authentication_error；未发现 42501 或 FCM credential error。不是声称日志完全无报错。

## 验证与 CI

- 本轮重新 typecheck、build、build:scripts、Lint 通过。
- 对实际封存回退模块：4 文件、25 项隔离测试通过（包括完整升级/只读降级/再升级与通知/额度）；另运行虚构库真实 dump/restore 成功。
- 独立续期维护：12 项 Python 虚构资料测试通过，含真实 PTY 超时清理；已纳入 CI。只读安全扫描：根项目生产依赖告警 0，开发 moderate 6 仍明示，未修改 Android 依赖。
- 新运维提交的两次中间 CI 被后继推送按既有 concurrency 策略取消，不是失败，也不算通过；最终运行 [40443685717](https://github.com/maocomet/yanlan/actions/runs/40443685717) **全部成功**，含新增 Python 维护安全测试及全部业务/浏览器回归。已部署的业务快照依据完整成功 CI [40417958386](https://github.com/maocomet/yanlan/actions/runs/40417958386)。
- 本次没有实际执行付费聊天、唤醒生成或真实手机通知测试；不把模拟测试等同真机通过。

## 可执行回退

以下命令只在用户批准的安全维护边界由运维执行，均保留空闲/并发门槛；遇到活跃聊天/整理，门槛会拒绝而不是强杀。

```sh
# 独立关闭推送，保留新事件/回执/设备/聊天和增量表
sudo python3 /var/lib/yanlan-quota-fcm-release-20261027/controlled-release.py push-disable
# 独立关闭额度和其续期 timer，聊天授权不变
sudo python3 /var/lib/yanlan-quota-fcm-release-20261027/controlled-release.py quota-disable
# 严重异常：启用已实测、保留安全补丁及记忆保护的只读降级
sudo python3 /var/lib/yanlan-quota-fcm-release-20261027/controlled-release.py fallback
```

关闭通知不会撤回已被 FCM 接受的在途通知。严重降级允许查阅，阻止聊天/记忆等写入，不恢复旧库、不删新列、不回到不认识 append_epoch/version 的原始旧代码。以上关闭命令仅完成静态检查，**没有为了演示而在线开关来打断用户使用**；只读模块已在真实恢复副本和虚构升级库实测。正常模式恢复需另走安全发布检查，不盲目删 drop-in。

## 手机最简验收

1. 现有 Preview 3 关闭再打开，保留账号和数据，无需换 APK；PWA 刷新一次。
2. 设置→提供商→Claude P：看五小时和每周**已用**比例、重置及更新时间。刷新受缓存/上游频率限制，不保证每次点击都发请求。
3. Preview 3 设置→消息通知→开启“新消息通知”、允许系统权限，确认“本机已注册”；隐私先用隐藏名称和内容。
4. 点击“测试系统通知”，切后台或锁屏检查。测试不启动 AI；“已排队”不代表手机已显示。点击通知验证必要解锁与跳转。
5. 用户自行在既有聊天生成过程中切后台，或使用原有唤醒；对比前台当前聊天不重复通知、其他页面轻提示、后台系统通知与回到聊天后真实消息可读。
6. 拒绝权限/关闭通知/退出登录后验证不会泄漏内容。网络或系统省电可延迟通知，消息始终以服务器记录为准。

发现异常时发诊断 request_id 或通知页面状态，不发送 Token、Cookie 或服务账号私钥。
