# 上传、MCP 与聊天改动（2026-10-20）

本轮开发基线为 `d5d286b`，已抓取并核对远端分支，无更新继承分支；独立分支 `codex/yanlan-upload-mcp-chat-polish`。正式前端基线仍为 `e64e3c8`，正式后端基线 `565873e`。只在开发分支、虚构资料、独立测试 PostgreSQL 中施工，没有部署正式服务、修改正式数据库、调用真实模型或删除真实聊天。原有两份未跟踪报告保留。

## 1～2 图片 413 与稍大文件

确认存在的独立边界：旧后端单文件默认20 MiB、图片默认40 MP，网页代理整请求32 MiB；头像虽允许解码后2 MiB，但普通JSON请求默认1 MiB，Base64膨胀后会先被拒绝。413不能单凭状态码判定属于哪一道，尚无用户原始失败文件/尺寸；不能声称已复现同一张私人图片。

实现：

- 普通附件默认单文件64 MiB、图片120 MP，保留配置覆盖、总存储配额与其他解析边界；没有取消限额。手机200 MP原图等仍可能超限，应明确提示缩小。
- 附件专用代理请求上限65 MiB，其他API仍保持原32 MiB代理上限；流式计数不把整文件读入内存。已知Content-Length提前检查，分块上传超限也返回JSON 413，不被上游断开覆盖成502。
- `GET /api/v1/attachments/limits` 需有效设备会话，只返回有效数字限额；客户端发送前核对大小。对旧后端404保留兼容；上传自身等待延长至5分钟，普通消息请求超时不变。
- 头像POST的JSON请求限额覆盖Base64及JSON开销，解码后2 MiB校验保持。真实文件过大、图片像素过高分别给出清楚提示。
- 当前分支原已包含未部署的JPEG大EXIF/SOF扫描修复（正式后端与原开发基线只有probe/service两处旧差异）；候选后端包含它，已有图片探测测试覆盖。没有把默认dev作为基线。

隔离验证：25 MiB虚构文件、48 MP PNG头夹具、超过120 MP的拒绝、超过普通1 MiB JSON但解码小于2 MiB的头像；代理34 MiB通过、65 MiB上限拒绝及分块413语义。不是对真实私人图片或真实模型输入能力的验收。上传成功不保证模型能够理解文件；已有能力检查/占位逻辑保持。

## 3 MCP OAuth 与连接页

已有后端OAuth基础被复用，新增列表OAuth入口和无认证连接显式切换OAuth的管理接口；已有Bearer连接不会被替换，自定义Authorization与OAuth冲突时拒绝切换。全局启停移到MCP列表，仍使用真实全局API并提示影响所有伙伴；伙伴授权语义不变。

点击OAuth先同步打开窗口，再从后端取得认证地址跳转；失败关闭空窗口。返回列表后有界查询认证状态，离开列表停止，不把“跳转成功”当“认证成功”。真实服务需要固定 `MCP_OAUTH_REDIRECT_URI` 及 `MCP_OAUTH_ALLOWED_ORIGINS`（包括独立授权服务器的origin）。未配置时先拒绝，不把原连接改成不可用的OAuth类型。

后端继续使用PKCE S256、一次性且有期限的state、绑定resource、服务端加密Token、刷新合并和失效处理；增加公开DNS校验的网络层、允许列表内独立issuer、固定well-known/OIDC发现回退、待授权数量限制。回调浏览器显示完成文字，API客户端保留JSON响应；请求日志去掉query/headers/body，避免code/state进入日志。OAuth凭据绑定服务器resource；修改URL使本地授权失效，旧Token不能发送至新地址。旧的无resource绑定OAuth包需重新认证，不能静默推断其合法受众。

参照：[MCP 官方 Authorization 规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)。当前支持公开客户端动态注册；不声称覆盖预注册机密客户端、任意认证扩展及所有MCP服务。需要用户提供不含Token的目标MCP地址，才能核对真实服务能力并完成用户网页授权。测试均使用虚构AS，不替用户登录第三方。

连接详情顺序：名称 → 服务器URL → 多组Header Name / Header Value → 保存连接 → 测试连接。保留添加/移除请求头，空的默认行不阻止保存；已保存的敏感值不回显，留空保留，改名时需重填。读取失败时不允许覆盖，保存后清空输入的敏感值。名称/URL与请求头沿用两个既有接口；如果后一步失败，会明确说明请求头已保存而其他字段未保存，不伪装原子提交。

测试按钮原位显示“测试中…”→✓/×，失败小字约5秒后消失；依据返回的 `test.status`，不是只看HTTP 200。握手成功后尝试复用既有工具目录刷新；刷新失败只提示目录未就绪，不把它冒充握手失败，也不声称原有独立refresh 500已修复。移除了独立发现按钮及第二个请求头保存按钮，不重写工具协议。

## 4 归档聊天永久删除

新增 `DELETE /api/v1/conversations/:id/permanent`，请求体 `{ "confirmation": "目标会话ID" }`。原DELETE软删除接口不变。

- 需有效设备会话、匹配确认ID、真实归档状态（含现有diary偏好）；明确取消归档的偏好优先于旧数据库标记。
- 事务内锁会话与相关偏好；拒绝active Generation、Claude绑定running/rotating或未确认结束的run。不会为了删除而终止Worker/进程。
- 物理删除本会话，并通过现有FK级联移除其消息、修订、Generation、事件、上下文快照及本会话绑定。同步写删除tombstone和最小审计；相关标题、最后会话和active偏好一并移除。
- 相关幂等缓存只保留内容为空的410墓碑；重复旧请求不得取回旧正文或重建会话。
- 审计失败全部回滚；重复删除204。前端只有已归档会话菜单出现入口，二次确认；本机发送/生成未确认时禁止操作。

不删除伙伴、记忆、其他聊天、共享附件、已有备份或Claude CLI自身会话文件。此处“永久删除”指檐岚业务数据库中的该会话，不承诺抹除其他设备离线副本和历史备份。代码回滚也不会恢复已经由用户确认永久删除的数据。

## 5 聊天顺序、布局与时间

发送时先显示带“发送中”的用户消息；得到服务端确认后替换为真实消息，再展示助手等待区。未知提交结果明确标记待确认；不编造发送成功，不改变message/generation幂等Key、abort/retry和Claude session/resume/fork语义。

助手流式更新不再重绘用户正文，用户气泡按自身内容宽度排版；移除空思考区占位文字，仍按已有公开摘要和真实事件更新。生成中不显示重新生成按钮，完成后放在用量页脚右侧并居中对齐。

消息时间使用服务端 `created_at`，格式 `YYYY.MM.DD HH.MM`，按设备本地时区。用户时间在头像下方右对齐；助手时间紧接输入/输出/缓存读统计，字号一致。窄屏允许左侧内容自然折行，右侧重新生成保持对齐；未知时间不编造，历史/多段助手消息也显示已有时间，但不重复Generation总用量。

## 测试及尚未验证

- typecheck、ESLint、TypeScript build通过。
- 本地完整网页虚构后端回归通过；新增消息顺序、用户气泡稳定、时间戳、生成中隐藏重试、OAuth弹窗和归档删除检查。最终数量和CI见对应Actions记录。
- 独立数据库验证上传、OAuth事务/凭据保护、永久删除/并发/回滚及既有软删、最后一轮编辑和停止；只在本次新建Unix socket测试实例执行原有migration，没有新增DDL或正式迁移。
- 诊断/资源导航回归、代理流式测试、日志隐私、配置和图片格式/探测单元测试。
- 未进行真实手机、真实私有图片、目标MCP账户授权或真实模型调用验收。公开CI只具备contents:read，用自身临时PostgreSQL与虚构凭据，无部署/签名/Release权限。

主要命令：

```sh
npm run typecheck && npm run lint && npm run build
node --test ui/diary/upload-proxy.test.mjs
node ui/diary/browser.test.mjs
node ui/diary/diagnostics-browser.test.mjs
node ui/diary/resource-navigation.test.mjs
# DB组需显式指定自己新建的 _test 数据库，禁止从正式配置推断：
npx vitest run tests/upload-boundaries.db.test.ts tests/conversation-purge.db.test.ts tests/mcp-oauth-route.test.ts tests/attachment-route.test.ts tests/conversation-message.test.ts tests/last-turn.test.ts --maxWorkers=1
npx vitest run tests/log.test.ts tests/config.test.ts tests/mcp-oauth.test.ts tests/attachment-probe.test.ts tests/attachment-mime.test.ts --maxWorkers=2
```

## 部署与回滚（发布前方案，当前状态见末尾）

本轮尚未正式发布。上次批准仅针对诊断中心前端，不能用它替代本轮后端发布许可。

候选代码相对正式后端没有新增数据库Schema/migration；只有上述后端功能和先前已验证的JPEG修复。正式发布前需重新核对完整差异、已应用迁移版本和备份/恢复路径，并在没有active回复时部署。后端使用独立冻结目录和该后端unit的明确覆盖，**不移动Backend与Worker共享的旧current指针**，避免Worker路径受影响；前端单独冻结目录发布。两者使用原认证、数据库、附件和Worker socket，不能接入测试库或预览夹具。

取得批准后只更新Yanlan前端和后端，不更改DNS/Cloudflare、Worker、Claude P、GOST、Xray、其他项目或Android签名。OAuth需要先核实目标MCP地址，配置固定回调和所需origin；不扩大成任意内网访问。

回滚保留前端e64e3c8、后端565873e及原unit/环境配置，分别恢复本轮新增覆盖；不重启Worker或回滚数据库。新版产生的普通记录仍能由旧版本读取。若用户已确认永久删除聊天，回滚代码不能找回内容，需另行决定是否进行受控备份恢复；不得自动覆盖正式库。

发布后先验证静态资源、401、数字限额和只读接口，再由用户用专门的虚构聊天验收上传、自己的MCP OAuth与测试、时间和归档删除。模型使用和不可逆删除由用户主动操作，不由自动发布检查触发。

## 最终验收记录

代码与候选快照：`4914da43ee7768e6f762059a647d8d1c4b45a5fb`。

[GitHub Actions 39422352077](https://github.com/maocomet/yanlan/actions/runs/39422352077) 已通过：77个独立数据库测试、47个单元测试、代理及诊断Node测试、诊断/导航浏览器检查、132项完整聊天UI回归，0个浏览器JS错误；typecheck、Lint、build通过。早期失败是新增测试夹具漏填旧数据库必填时间，已补齐字段后重跑，没有放宽校验。

另已准备前端与后端冻结候选、文件SHA-256清单；后端从源码编译到全新目录，避免旧dist残留。依赖锁与现有生产后端逐字节一致，复用原冻结依赖只读路径，不安装或修改生产依赖。编译产物已在独立测试库完成health 200、未认证401、新路由注册检查；这仍是隔离验证，不是正式生产验收。

候选未被现有服务引用，未修改正式路由、数据库或服务配置。完整日志和截图只保存在私有运维目录；正式发布及真实OAuth验证仍待用户确认和具体MCP地址。

## 2026-10-20 正式发布更新

用户随后明确批准本轮前后端发布及 GitHub 提交。现正式前后端为4914da4，旧目录保留，没有执行正式数据库迁移；上述“未发布/待批准”仅描述候选准备时点。发布验证、檐岚 Worker 原有依赖导致的联动重启、尚待真实验收及本轮回滚方式见[正式发布记录](production-release.md)。OAuth真实验证仍需要具体MCP地址。
