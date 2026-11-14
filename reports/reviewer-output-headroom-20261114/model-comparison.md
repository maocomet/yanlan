# 审核模型资料比较（2026-11-14）

任务为最多12条短候选中选择最多4条或明确不选，输出短 JSON；不需要大型推理模型。以下是公开资料比较，并非真实模型准确率榜单。未外发私人记忆、未进行付费压测、未更改生产模型选择或授权。

| 候选 | 标准输入/输出美元每百万 Token | 适用判断与限制 |
|---|---:|---|
| Gemini 3.5 Flash-Lite；OpenRouter `google/gemini-3.5-flash-lite` | 0.30 / 2.50 | 速度优先候选。官方定位低延迟子任务/结构化处理，支持结构化输出；OpenRouter页面当前标准端点首字延迟约0.68–0.71s，是聚合观测，不能当作CC上的整次审核耗时或承诺。 |
| Qwen3.5-Flash；OpenRouter `qwen/qwen3.5-flash-02-23` | 0.065 / 0.26 | 费用优先候选。发布页强调速度与效率；中文短候选适配性仍需虚构标注集验证，不能凭品牌声称准确率更好。 |
| 当前 DeepSeek `deepseek-flash` | 缓存未命中：峰时0.30 / 1.20；非峰时0.15 / 0.60 | 无须更换供应商，先修复原1024总上限问题。官方默认开启思考，可能增加短分类任务耗时。本轮不擅自关闭用户思考能力；调低或关闭应限定审核专用配置并另作可验收变更。 |

只算示例、不是账单：每次约2200输入+100可见输出、**不含思考**、未命中缓存时，Gemini标准约$0.00091，Qwen约$0.000169；实际隐藏思考、路由、重试、地域价格会改变费用。不要使用Flex/Batch等面向低价而延迟不同的通道冒充标准实时速度。

建议优先在功能模型中由用户选择 Gemini 3.5 Flash-Lite，按界面重新确认审核目的地和费用授权；若费用优先，试 Qwen3.5-Flash。第一轮用虚构的正相关、无关、歧义和注入文本案例观察准确率、JSON有效率、零选择率及完整响应p50/p95，再决定最终长期模型。没有实测证据时不能称某个模型“最好”。本轮不自动切模型，不主动新增付费请求。

原始资料：
- Google模型：https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite
- Google价格：https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite
- OpenRouter Gemini端点及延迟：https://openrouter.ai/google/gemini-3.5-flash-lite
- OpenRouter Qwen价格：https://openrouter.ai/qwen/qwen3.5-flash-02-23
- DeepSeek价格及默认思考模式：https://api-docs.deepseek.com/quick_start/pricing/
