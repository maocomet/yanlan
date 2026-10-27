# Claude P 整理超时与 Worker 名额修复

## 已确认原因

正式后端为 `8fd1acab7f9a780ac9c260079c5ee2208e908c0a`，自有 Worker 为 `8ed37daa27bb873e78abacf2e45cec731f7f750c`。只读核对数据库的事件类型、时间、工具名和状态，不输出私人正文。

- 维护 Generation 冻结参数 `generation_timeout_ms=300000`。前两次恰在五分钟截止时失败；两次均有真实公开 reasoning 事件、成功的 skill_read，第二次还有正文与建议工具调用。不能归因为未读取 Skill、断网或上游无响应。
- 第二次两批 maintenance_propose 被参数保护拒绝：存在不适用于目标类型的字段，一条来源不属于冻结范围；之后两次提交成功。未观察到 maintenance_finish 成功。参数错误可能增加耗时，无法从这些元数据证明模型为何长期思考。
- 生命周期截止回调只取消本地信号，未调用对应运行实例的远端 abort；Worker 没有使用 generation_timeout_ms，而按默认三十分钟限制运行。数据库已失败、进程仍在运行，造成两名额占满。
- 三次后续请求的持久化错误均包含固定错误 `worker process limit reached`。映射又将 provider_overloaded 丢失为 external_runtime_error。

## 最小修复

1. 截止回调保存 timeout 后，同时取消本地读取并调用实际 runtime.abort；生命周期等待这次取消完成后才返回，使轮换不会在本次取消确认之前启动下一次尝试。
2. Worker 将冻结的 generation_timeout_ms、旧 timeout_ms 和自身上限取合法最小值；非法值不扩大三十分钟硬边界。即使 backend 退出，Worker 自己仍有截止时间。
3. Worker 的 abort 回执等待子进程 completion，实际退出后才释放名额；相同 generation 不得同时重复运行；异常路径也停止并等待对应进程。保留后端连接断开时允许任务继续的现有恢复语义，不把手机掉线当作停止生成。
4. Claude P 后台整理每段上限五分钟调整为十分钟，普通 API 整理仍五分钟；普通聊天、工具权限、模型输出上限、三次尝试上限均不变。
5. provider_overloaded 穿过 External Adapter 和 Runtime 错误映射，前端使用现有容量错误提示。

不增加并发名额，不伪造 finish，不跳过 Skill、提案或来源校验，不改 Session 内容或历史。无数据库迁移，无界面改版。

## 本次即时恢复

先确认相关三次 Generation 均为 failed，且当前数据库无活跃 Generation，再仅向檐岚自有 Worker 的鉴权 abort 接口发送它们的 ID。最后一个残留进程退出，active_runs 从 1 降至 0；Worker PID 未变，独立 Claude/代理/Tunnel 单元状态及 PID 未变。没有重新触发整理或收费模型。

## 测试与验收

新增测试覆盖冻结期限传递、异常期限、后端连接断开后的独立 watchdog、实际退出前不释放名额、不提前确认 abort、容量错误代码，以及真实隔离 PostgreSQL 下的 timeout 终态唯一性、远端取消等待、无 Epoch/审核提案副作用。现有 Claude P 轮换隔离测试同时检查维护期限为十分钟。

正式模型能否在十分钟内完成仍需真实验收；十分钟是有限分段截止时间，不是保证完成的承诺。未完成 maintenance_finish 仍不得轮换；参数校验仍严格执行。具体结果见下方发布记录。

## 发布与回退

只在无活跃生成、无待运行维护任务、Worker 实际空闲时发布自有 backend/Worker。沿用完整一致性备份及隔离恢复验证，不执行生产迁移，不恢复旧数据库覆盖新数据。保留原构建与兼容新库的只读入口，异常时在安全边界降级，保留 append_epoch/version、全部历史、Skill 和待审核记录。独立 Claude Gateway/Worker、GOST、Xray、Tunnel、DNS 和网络不在变更范围内。

手机验收：先在新对话进行一次 Claude P 聊天；在绑定对话手动整理，退出 PWA 后重新进入查看进度；确认成功才轮换、失败则原聊天仍可继续。不要连续重复触发；观察是否仍出现不准确的“外部运行不可用”。真实模型整理可能消耗额度，本轮自动测试仅使用模拟模型及虚构资料。


## 已验证发布结果

- 修复提交及正式 backend/frontend/自有 Worker 构建：`7d66c90eed3a64ceeeb39628d69e1ec72821a86d`。
- [CI 40054963598](https://github.com/maocomet/yanlan/actions/runs/40054963598) 最新完整运行成功，包括 Lint、TypeScript、构建、隔离迁移、数据库及 Runtime 回归、真实浏览器聊天/诊断/Skill/轮换验收。Android 仅检查现有资源和桥接测试，没有构建 APK。
- 本地隔离数据库轮换 36 项、Claude P 轮换隔离 1 项、Worker/协议/名额 37 项、生命周期截止取消 1 项均通过；额外 CLI/Worker 配置和状态等 42 项通过。使用发布用编译产物的升级→只读回退→再升级演练通过。
- 首次 CI 与一次本地旧聊天浏览器用例在 `browser.test.mjs:1578` 的模拟恢复后发送处超时；后续同版本 CI 全部通过，增加临时观测的同版本本地浏览器全部 165 项通过、无页面异常。没有修改前端或放宽用例；保留这项时序不稳定记录，不能声称已定位或修复该旧用例的根本原因。临时观测文件已移除。
- 发布前再次核实活跃 Generation、原生绑定、后台任务与 Worker 实际运行均为零，使用创建门控再确认后才切换自有服务。
- 新的一致性备份已实际恢复到独立数据库，全表/序列指纹及约束一致，473 个持久文件哈希一致；旧构建与配置保留。没有把恢复数据库覆盖到生产；没有生产 Schema 修改，仍 28 个迁移。
- 实际应用身份权限检查通过；正式私有 Skill 接口未登录返回 401。自有 Worker 健康与就绪均通过、版本等于发布 SHA，active_runs=0。
- 正式入口根页面和健康检查 HTTP 200，根页面包含新 SHA。公开 healthz 不提供构建 SHA，构建以实际 systemd 路径、自有 Worker 版本和后端本地 healthz 共同确认。
- 独立 Claude Gateway/Worker、代理和 Tunnel 的状态及 PID 保持不变；无 DNS、网络、正式 Session 重置或私人数据删除。
- 没有主动进行真实模型或收费整理验收，没有自动重跑失败任务。十分钟截止适用于新建的 Claude P 维护分段；实际模型是否成功完成仍待用户验收。提案参数、冻结来源、Skill 读取和 maintenance_finish 检查继续严格执行。

私有操作手册保存安全的只读降级/恢复命令和备份回执。回退使用当前兼容数据库的只读产物，不删除列、不恢复旧库覆盖新数据；恢复正常服务前仍须检查空闲边界。详细内部路径和凭据不提交仓库。
