# GitHub 版本与分支清单

调查时远端20条分支；均是完整 Android 基线的祖先。本轮另建诊断中心分支。下表“已继承”仅表示提交可达，不等于 GitHub PR 已合并，也不是删除授权。

| 分支 | Commit | 完整基线已继承 |
|---|---|---|
| backup/yanlan-v0.2-local-20261004 | `5a2210962f590d15a030d3db49e4678196e7fbea` | 是 |
| codex/yanlan-android-local-first | `68ad30d2e9f34b02f3a42f3d635a3161cf19fb28` | 是 |
| codex/yanlan-button-network-audit | `6f6cad947df8ade72b9cde3f88121906fc00e888` | 是 |
| codex/yanlan-chat-memory-polish | `cf0989898a415852a395f86d13823057c80b17da` | 是 |
| codex/yanlan-connection-diagnostics | `3f1db7fb7cabda2192ddbc605733c459ebf16558` | 是 |
| codex/yanlan-deepseek-vision-attachments | `0b212522362661abe14c644bc4d3e4ec9740b158` | 是 |
| codex/yanlan-diagnostics-version-fix | `e8389c3231a9592067ae1eb88aa08e864ee91e6b` | 是 |
| codex/yanlan-diary-live-v1 | `b2048f9b0ef512f704b6789c38828d5ca7283300` | 是 |
| codex/yanlan-diary-prototype-v1 | `e296552860d146637f9fe4b2422a0ba42fe11cae` | 是 |
| codex/yanlan-edge-protocol-diagnostics | `07af9cf956dd3569625a5e3198bac5cefbf7c361` | 是 |
| codex/yanlan-navigation-performance | `c542202d9c194edd05c4dc0d14155c292da38871` | 是 |
| codex/yanlan-network-recovery | `082096744f957c05eb5ff3a1a15c90b8728c78f9` | 是 |
| codex/yanlan-paper-pwa | `9fa9e7077e2a44d274fec96ce4ab5da293b06f75` | 是 |
| codex/yanlan-paper-stream-memory-ui | `83030ccad49cab5821b734c53580cd3f2b53e000` | 是 |
| codex/yanlan-preferences-navigation-fix | `d4da513b82d6db23de0cb7842a3d8bf7890560a8` | 是 |
| codex/yanlan-resource-navigation-fix | `abe68084b52b967e68714719465b9ec037c97353` | 是 |
| codex/yanlan-stream-usage-ocean-swipe | `2c9a331015cb50943222c94492c9a77c35d41e4c` | 是 |
| codex/yanlan-usage-avatar-last-turn-v1 | `f262b15a433bef547d3f2940b1d97490beb78d9c` | 是 |
| codex/yanlan-v0.3 | `8d818e8d0615d66e94d932b433150ca6a4628831` | 是 |
| dev | `dce2192247928336ec0629bafe8c4f7315f58b60` | 是 |

## 运行和交付对应

| 项目 | 实际版本 |
|---|---|
| 当前生产前端（2026-10-21批准删除修复） | `ef97d9f8808eb7555ee69e576bc17ddc1785cbcb` |
| 前后端直接回滚版本（旧目录均保留） | `9d3aa7b0dd599f127458b2adc9635ff0c8db2e27` |
| 当前生产后端（2026-10-21批准删除修复） | `ef97d9f8808eb7555ee69e576bc17ddc1785cbcb` |
| 独立 Worker 代码（保持不变） | `565873e42ca6a716fe168bf2aeec5f2257c85d25` |
| 历史 Gate7 staging release 标识 | `636d312cf52232b7f73b77607a3acb4641b5baa8`；角色和依赖见私有服务清单 |
| 原 US2 版本 | meta/package `0.1.0`；未找到精确部署 SHA，不强行映射 Tag |
| Android 原始基线 | `68ad30d2e9f34b02f3a42f3d635a3161cf19fb28` |
| 已交付 Debug APK 嵌入版本 | `37265eadd966089d73812e64aedf93100afff17d` |
| 本轮开发分支 | `codex/yanlan-diagnostics-center`；提交明细见最终报告 |

默认 `dev` 仍为 `dce2192247928336ec0629bafe8c4f7315f58b60`，比原 Android 完整基线落后276个提交。没有切换默认分支或覆盖它。两份原有未跟踪报告未被暂存、删除或改写。只新增独立提交与分支，无强推/历史重写。

## Tag、Release、CI 与整理建议

- 真实远端 Tag 仅 `v0.1-backend`，对应旧版默认提交；保留。
- 已发布 Release 为后端v0.1；另有 Android Debug **草稿** Release，标签名字段为 `android-debug-37265...`。该字段不等于已创建的远端 Tag，实测 matching-refs 未列出该 Android Tag。草稿内APK和JSON保留，未覆盖或发布。
- 当前工作流没有 Tag/Release 触发正式部署的规则。原 Android workflow 在指定 Android 开发分支 push 或手动执行，构建普通Debug；手动固定preview签名工作流仅存在开发分支文件，未验证注册/运行。新诊断CI只有read权限，指定诊断分支push或手动执行，不发布Release。
- 原 Android CI 成功记录：https://github.com/maocomet/yanlan/actions/runs/39201931835 。大量旧 cancelled 记录来自同分支并发取消，不能视为每个代码版本都构建通过。
- Actions artifact额度此前已满，Debug草稿是私有候选产物的保留方式。本轮不删除其他产物、购买资源或改历史记录。
- 没有读取或清理其他项目。仓库当前为私有；本文仍按可公开标准，不包含真实IP、内部端口、运行密钥或私人日志。
- 推荐验收完整分支后确定长期维护主线，单独审批是否调整默认分支。旧分支先作为版本索引保留；本轮远端删除候选为空，不能仅因代码已继承就认定无用途。
- 本轮没有创建正式Tag、变更Release或部署。所有本地独有提交将在安全测试后普通推送到独立功能分支，最终报告注明远端核对结果。

2026-10-19收尾确认：本轮独立分支已普通推送；新增后远端共21条分支。源码快照a084419的诊断/网页CI成功；后续仅文档收尾不重写该测试/构建来源。原默认分支、Tag、Release和旧分支保留。

最后的本地追踪修正：原 remote.origin.fetch 仅抓取备份分支，已备份该非敏感配置并在本仓库恢复标准all-heads抓取（不prune），补齐远端追踪引用。没有改远端历史。重新核对当前HEAD不存在尚未推送的提交；两个原有未跟踪报告仍原样保留。

2026-10-19后续发布：手机预览验收后，用户明确批准仅发布诊断中心前端，现正式前端为e64e3c8。后端与Worker未更新，未修改DNS/Tunnel、数据库、签名、Tag或Release。详见[前端发布记录](frontend-release.md)。上述早期“未部署”描述为当时收尾审计状态，不代表本次批准后的当前前端。

2026-10-20：经用户再次明确批准，上传/MCP/聊天改动正式发布至独立前后端目录，代码快照4914da4。未改变Worker代码，但原有Requires依赖导致檐岚自己的Worker联动重启并恢复；其他受保护服务PID不变。详见[本轮发布记录](../upload-mcp-chat-20261020/production-release.md)。

2026-10-20后续：用户验收通过并批准补齐两个样式细节后正式发布，前后端快照现为9d3aa7b；直接回滚点4914da4。详见[聊天、文件存储与MCP发布记录](../upload-mcp-chat-20261020/chat-storage-production-release.md)。旧调查分支、Tag和Android条目仍为各自调查时点事实，不代表本次重新核查或发布Android。

2026-10-21：用户明确批准删除故障修复后，正式前后端已切换至ef97d9f，直接回滚点9d3aa7b；数据库结构、Worker代码和其他受保护服务不变。详见[删除修复及发布验证](../upload-mcp-chat-20261020/delete-hotfix.md)。
