# 线上核验（未发布新版）

实际进程探针时间见 `evidence/production-preflight.json`：主前端与后端 `61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd`；自有 Worker `7a9088b4137334951a1e52a411d32d0115d2009c`，相关已盘点单元 active/running。没有重启。

公开两个入口 /healthz 与 /connection-check-v2 使用 curl 均 HTTP 200，诊断版本仍为 61b5bcf。先用 Python urllib 的请求返回 HTTPError（未记录准确状态），后用 curl 复核成功；不能把前者编造成服务宕机，也不能把后者称为全部业务成功。见 `evidence/public-health.json`。

未执行真实账号登录/聊天、模型请求、私人记忆读取、真实手机、Android Debug 或旧 Preview 联调。本轮 18 项本地预检安全测试通过，CI 仅覆盖同一探针和虚构 fixture。全套发布测试因早期 NO-GO 未重跑；历史 PR18/20 的绿灯不替代最终发布 SHA 验证。

本轮没有改变新外发授权/午夜体检开关；新功能未上线，不能声称新版 OFF 状态已通过上线验证。现有正式服务保留。
