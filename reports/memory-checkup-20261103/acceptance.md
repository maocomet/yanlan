# 阶段5人工验收（仅开发分支，待审核）

本轮不提供新的公网入口、不部署、不改生产资料。截图及自动测试均使用虚构伙伴、隔离PostgreSQL与模拟模型；不能据此认定真实Provider、真机或正式环境已经验收。

## 手机界面

在后续获准的验收环境登录虚构账号后：

1. 伙伴→记忆：原星空、天空、海洋、湖泊仍可进入；另有记忆设置、记忆待办。
2. 记忆设置→午夜记忆体检：开关默认关；时区可以键入 `Asia/Shanghai` 或其他IANA名称；高级配额在折叠内。保存后显示服务端实际值；另设备改动造成冲突时恢复服务端设置。**开关不等于外发同意**，未配置执行器时必须如实显示未配置。
3. 功能模型→记忆整理员：选择普通API模型；伙伴私有资料外发同意中的夜间检查独立授权。不得为测试直接使用私人资料或真实付费模型；先用隔离mock验证。
4. 记忆待办：星点稳定散布，刷新并重新进入不洗牌；每颗代表真实待办。类型、状态手风琴筛选，下面列表可替代点星星。
5. 打开久远/过长/疑似矛盾/可能重复详情：只见中立依据，不应出现自动改写建议。查看记忆应打开原有记忆详情；历史来源只读保护仍生效。
6. 同版本来源可填写理由“保留原样”；暂缓需手工填写带时区的未来时间，仍占未完成积压。没有真实已审计记忆变更时点“已完成”必须失败并保留卡片。来源改动后旧待办显示版本变化，可明确标过期；不得把过期依据当作已经处理。
7. 断网时失败提示可见，不假完成、不丢输入；此页私有内容不写共享缓存，**不承诺完整待办离线缓存**。卡片外点击、Escape及Android返回关闭当前卡片；减少动画偏好有效。

## 后端受控验收

- 独立配置低权reader/worker且数据库UTF8后，使用可控时钟在隔离环境推进至00:00；不改生产时钟。关闭自动检查不影响普通聊天。
- 老记忆严格超过14天；正文+有效追加超过850个Unicode字符，每类最多5条；同源可合并类型。同版本保留原样后不反复登记。
- 当日最多新增10条、pending+deferred最多10条；满额暂停，腾出积压后续接游标，当天新增额度不返还。
- 语义最多2对，整理员独立同意、受控来源、无工具；JSON中不接受陌生ID、版本、伪造摘录或处理建议字段。没有就绪向量可回退本地关键词/真实关联候选。截断只算部分检查。
- 重启恢复：未知外发不再次付费；已保存语义结果重放不再调用模型；明确未外发的失败至多3次；独立检查不创建聊天、Generation、Claude Session或湖泊提案。
- 普通API/Claude P普通聊天及已有定时唤醒，可由模型自行调用list/get/resolve三工具。未授权伙伴/关闭记忆/关闭工具均拒绝；处理待办不会越过正式记忆CAS、固定卡及湖泊审核。

## 自动验证入口

设置显式本地测试URL及TEST_DATABASE_NAME，禁止使用生产连接：

```sh
npm run typecheck && npm run lint && npm run build && npm run build:scripts
npm test -- tests/memory-checkup.db.test.ts tests/memory-todo-runtime.db.test.ts --retry 0
node tests/memory-checkup-migration.mjs
node tests/browser/memory-checkup.browser.mjs
```

完整专项CI见 `.github/workflows/memory-checkup.yml`，不触发Android构建。相关已有回归包括memory-integrity/relations/vector/hybrid/recall-dedup/cc-recall-dedup，以及原四域38项浏览器检查。迁移/权限/回退见 `ops/memory-checkup/README.md`。

## PR #14 Review补修验收

新建待办后再删除或拆分取代来源：新工具详情及页面不得出现旧正文、旧追加、旧basis或旧resolution，只显示失效元数据。kept不得成功，deleted/superseded也不得handled假完成；使用详情给出的当前版本可明确expired。卡片仅用户点击“查看历史”后才通过现有认证接口读取历史快照。普通正文改写及固定卡清空也应使旧依据隐藏；同版本旧格式数据哈希变化同样受保护。本轮新增证据见 `review-followup.md`、`review-browser-checks.json` 与 `screenshots/todo-redacted-{360,390,430}.png`。
