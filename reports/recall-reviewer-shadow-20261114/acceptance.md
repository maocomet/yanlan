# 隔离验收

所有数据均为虚构；独立本机 PostgreSQL 16 + pgvector，明确 TEST_DATABASE_URL / TEST_DATABASE_NAME。没有测试目标回退到生产库，没有真实模型费用或私人数据外发。

## 已执行

- TypeScript、ESLint、后端构建、脚本构建及历史迁移/发布布局校验。
- 12个相关测试文件164项通过；增加账号边界、非文本模型与Claude原生压缩边界验证后分别增量通过，再加5个正常Runtime/Lifecycle/预算文件92项通过，合计259个不同用例；专项CI将对同一提交运行完整17文件（不依赖旧PR绿灯）。
- 审核模块32项数据库测试：真实租约/领取、并发两个消费者、失败不重付费、无候选/无授权/仅保存模型、撤回中止、编辑/记忆版本/Epoch/密钥/模型变化使结果作废、配额原子预留与重复beforeSend、旧排队/未知运行不重试、四种真实适配器连接fake HTTP、错误JSON/length/429/取消、非文本模型拒绝、其他伙伴及非主账号拒绝。严格协议16项单测。
- 既有回归：阶段A评分与clear/append epoch、4条4000预算、五轮API/Claude Lifecycle、RECALL片段去重与Epoch遗漏恢复、唤醒原生去重、向量索引、体检工具与权限、正常Provider/预算/停止/网络/Lifecycle。
- 真实 dump/restore、0042重复迁移、受限应用角色实际读写、旧阶段A服务读取新结构、回退后再升级保留升级后数据：5项验证。见 migration-evidence.json。**不是生产数据备份/恢复验证**。
- 真线程256条/491520字符，父事件循环继续响应、64MB/2.5秒限制及提前取消；具体本次测量见 thread-evidence.json。不把本地耗时宣传为生产性能。
- 真实 Chromium + 本机真实前后端/数据库：功能模型旧版/新版对照，26项检查（含键盘展开与焦点）；既有向量设置浏览器25项检查，包括360/390/430/1024无横向溢出、独立授权、CAS/离线、路由离开、慢网/错误/深色系统偏好。真机未测。

## 首屏渲染证据

200/600/1000ms接口延迟场景，修复前请求顺序串行，真实可见组数0→1→2→4；修复后3个请求同批启动，可见组数0→5，完整挂载1次、每端点1次请求。具体请求waterfall、加载帧及总耗时见 browser-evidence.json，不把单次固定延迟实验等同生产提速比例。

截图（均为虚构账号）已人工查看：
- [功能模型390px](function-models-390.png)，另有360/430/1024。
- [独立审核授权360px](reviewer-settings-360.png)，另有390/430。

复用纸页折叠、按钮、手绘开关和输入。没有改动其他AI负责的天空场景，也没有安装大型UI库。

## 合成审核对照：只验证闭环，不是模型收益承诺

15个完全虚构人工标签场景，固定脚本模拟小模型回复；刻意包含一例漏选，协议/候选覆盖接受真实检验，但不存在真实模型准确率测量：

| 路径 | 平均P@4 | 有正例场景平均召回 | 错选数量 |
|---|---:|---:|---:|
| legacyRRF | 0.1500 | 1.0000 | 5 |
| bm25RRF | 0.1333 | 0.8889 | 7 |
| customV1 | 0.1500 | 1.0000 | 8 |
| scripted reviewer | 0.1333 | 0.8889 | 0 |

零错选来自预编写fake回复，**不能**据此宣称真实审核更准确。stage A新公式也没有证明胜过旧排序。线上影子无人工标签，不显示“准确率”。

## 可复现

```sh
npm run typecheck && npm run lint && npm run build && npm run build:scripts
# 只允许显式指定隔离测试库，不能用正式DATABASE_URL
npm test -- tests/recall-reviewer.unit.test.ts tests/recall-reviewer.db.test.ts --retry=0
node dist/scripts/evaluate-recall-reviewer.js --synthetic
node tests/recall-reviewer-thread.mjs
node tests/recall-reviewer-migration.mjs
node tests/browser/recall-reviewer.browser.mjs
```

完整回归集合与工具准备见 `.github/workflows/recall-reviewer-shadow.yml`，只使用模拟Provider和专用PG服务，无签名Secrets/生产凭据，也不触发Android构建。远端CI结果以本实现PR对应SHA的Checks为准；联合UI候选需要再验，不能复用本次绿灯。

## 发布后手机验收（现在尚未上线）

1. 设置→功能模型→记忆召回审核模型，选择连接与真实模型；保存不会立即调用。
2. 伙伴→记忆→记忆设置→召回审核影子，核对接收方与额度；单独同意外发并开启，保存。
3. 正常聊一轮，完成后约5秒可刷新最近记录；看候选/选中/与旧召回重合/用量费用或不可用/失败码。助手实际收到的记忆仍走旧召回。
4. 点击「关闭并撤回授权」随时停止新的审核。已发出资料不能被撤回。

待验证：实际便宜审核模型的筛选质量、真实手机键盘/读屏/PWA、Android打包版同步、天空UI联合PR、生产备份/恢复/迁移权限/切换及外网验收。未完成项不计为通过。

CI环境修正：首次远端运行在259项业务测试及线程检查通过后，因 ubuntu-latest 已指向26.04、仓库无 postgresql-client-16 而停在工具安装（不是恢复验证通过）。专项工作流改用官方支持的 ubuntu-24.04 标签以匹配PG16客户端，随后完整重跑；最终结果看PR同SHA Checks。参考：[GitHub runner标签](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job)。没有跳过恢复/浏览器步骤。
