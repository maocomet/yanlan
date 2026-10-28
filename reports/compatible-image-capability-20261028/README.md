# 自定义兼容 API 图片能力丢失修复

## 状态与基线

基于实际生产后端 `81fa19331a83ec0ef08830561c09618d5985b7c0` 及其发布文档提交 `e4d9125`，分支 `codex/yanlan-compatible-image-capability-fix`。本版已开发、定向验证，并在用户明确批准后以 `c74976f90beceb8a634b9cef19bb32dda9ce1f8d` 完成仅后端正式发布，见 [发布记录](production-release.md)。保留此前记忆直接写入、修订投影、召回去重及其他完整功能，没有从旧dev覆盖。

## 有证据的根因

只读核对线上版本及最近相关 Generation 的类型元数据：这些普通API请求使用openai-compatible，图片被冻结为 derived_text / source=placeholder / reason=unsupported_modality。没有读取用户正文、图片、API Key或完整快照。

进一步只读检查对应模型缓存：归一化 input_modalities 为空，但同一缓存原始 architecture.input_modalities 明确包含image。src/provider-model/parsers.ts 把openai-compatible交给parseDeepSeekModels，只提取精简字段，丢弃上游公开的图片能力，之后能力门禁误判为不支持并替换为文字占位符。

这是已证实的檐岚请求构造前能力丢失，不是仅凭模型的自述推断“不支持图片”，也没有证据认定上传本身失败。未对所有模型/提供商作泛化结论。

官方契约参考：[OpenRouter模型字段](https://openrouter.ai/docs/api/api-reference/models/get-models)、[图片输入格式](https://openrouter.ai/docs/guides/overview/multimodal/image-understanding)。本版读取上游声明的architecture.input_modalities，复用已有image_url/base64及Responses input_image适配，不硬编码实际模型识图清单。

## 最小修复

- src/provider-model/parsers.ts：兼容API复用现有多模态模型列表解析器，保留上游明确的能力、窗口及工具参数；专用DeepSeek解析/能力策略不变。只有id的兼容模型仍保持未知，不依据名字猜测。
- src/chat/generation-create.ts：兼容已有错误缓存。当归一化模态为空，仅从同一连接、完全相同model ID的已有原始元数据恢复明确声明的模态。非空的归一化text-only保持原样，不借用其他模型的声明。
- 不修改数据库缓存、不强制刷新上游、不修改伙伴配置、原始文件或已冻结Generation，故无需迁移或用户重新配置；后续新Generation即可正确判断已有缓存。
- 图片字节仍只在生命周期中经原有受控读取临时进入Provider wire，不写入公开事件或快照。不改鉴权、SSRF防护、附件限额、Claude P或UI。

## 最小必要验证

- 4项解析单元检查通过：明确图片声明、无声明不猜测、纯文本/非法字段、专用DeepSeek不受影响。
- 6项隔离真实PostgreSQL/模拟Runtime检查通过：现有空模态缓存通过流式Chat Completions、非流式Chat Completions、Responses三条路径实际传出测试PNG的data URL；正文完成保存；冻结附件不含base64；旧缓存不回写。未知、text-only和原始model ID不匹配均保持占位。
- 首次数据库检查有6项在请求前被测试fixture.invalid地址触发既有SSRF端点校验拒绝；仅把虚构测试地址改为fixture.example（所有传输仍由mock处理）后复测这6项通过。没有修改生产端点策略或跳过校验。
- TypeScript后端构建、改动文件ESLint、git diff --check通过。没有重新运行整套CI、浏览器回归或APK构建，没有真实模型费用或生产写入。

## 发布与回退准备

只需后端受控发布，不需要前端/APK更新、数据库迁移或生产能力数据回填。此前运行81fa193；随后用户单独批准发布，已完成安全空闲门禁、备份实际恢复及兼容回退验证并切换c74976f。无关Worker、Claude Gateway、Cloudflare、GOST、Xray、网络与密钥不可改变。

旧产物81fa193兼容全部现有数据，可代码回退；回退会恢复旧的能力误判，不应恢复旧数据库覆盖后来聊天。

## 手机验收（上线后）

选择上游确实声明image输入的同一兼容模型，在新消息中重新发送一张无敏感内容的小图片并询问细节。API回复、思考、Token统计和正常终态应保持原逻辑；无需重新下载APK。未知/不支持图片模型应诚实保留占位，不能冒充读取成功。

历史旧请求已冻结为占位，不会被本版追溯改写；重试旧Generation仍遵守原快照，不能把它当作新修复已生效的验收。需要发一条新的图片消息。模拟出站数据通过不等于实际Provider已验证，用户需在正式发布后完成真实模型验收。

## 补充：图片占位按用户要求精简

用户进一步明确：支持识图的API应收到真实图片，不支持的仅看到文件名（例如photo.png）。现已将图片MIME的placeholder文本改为原始文件名，保留source=placeholder、unsupported_modality、原MIME、附件ID及哈希等内部处理元数据。不附加模型名称、禁止性指令或长段“无法读取”文字。PDF、音频等其他附件的降级/派生规则不变。

同一规则用于本轮附件和当前不支持识图的历史原生图片降级，不修改冻结历史。图片原件保留，内容接口仍需鉴权；支持识图时继续发实际像素数据，不把占位符冒充视觉输入。

此次调整仅运行13项直接相关检查：6项兼容API缓存/真实出站映射、6项不支持附件与原快照保护单元检查、1项完整上传→普通文本模型实际请求→回复完成及原图鉴权读取的HTTP/数据库闭环，全部通过；其余32项按筛选未运行。后端TypeScript构建、改动文件Lint通过。没有浏览器、APK或整套CI，没有收费模型调用。

实际改动另包括src/context/attachment-parts.ts及对应占位/HTTP断言。仅后端发布已另获授权并完成，实际切换结果见 [发布记录](production-release.md)。
