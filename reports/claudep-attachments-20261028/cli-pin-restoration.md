# Claude P 固定CLI恢复与发布检查更正

2026-10-28，用户明确授权恢复后完成。应用代码版本仍为7a9088b4137334951a1e52a411d32d0115d2009c；本次仅修复自有Worker的运行配置。

## 确认原因

原已升级CLI2.1.280仍在，SHA-256与2026-10-24升级报告一致：
`1e08503dbdf3c2cb0d706d32f3408277388d1c76ef108673e8fe42c1b322925b`。

原生产发布override在ExecStart的env启动器中内联指定CLI路径及CLAUDE_CODE_VERSION=2.1.280。基础unit仍保存旧CLI2.1.236。附件发布覆盖ExecStart为直接Node启动，未保留这两个参数，导致使用旧CLI；程序文件本身没有被降级替换。

此前版本核对只看systemd基础Environment并执行该路径的--version，没有复核旧ExecStart内联环境及真实运行进程。这是发布检查缺陷。本机模拟Sonnet的结构化图像协议通过，不能证明Opus模型接受该客户端版本。

在用户要求核对指定Session记录后，仅检查该原生Session的相关错误元数据，确认两次上游错误明确写明：Claude Code2.1.236不支持所选模型，需要2.1.280或更新版。未修改Session文件，未输出私人聊天或完整原生Session标识。此次证据解释附件发布后的版本拒绝，不把发布前其他失败未经核实归为同一原因。

## 已执行恢复

- 先核验保留2.1.280的实际版本及完整文件哈希。
- 使用真实2.1.280、全新临时HOME/配置、虚构APIKey和本机模拟接口运行图片/文本输入契约检查：真实image block到达模拟接口，CLI成功exit0，无真实账号或付费调用。
- 备份自有Worker原unit及全部drop-in，存root私有目录。
- 复核Generation、Session占用、原生运行、轮换和唤醒均空闲；持数据库创建门禁锁执行切换，不中止活跃任务。
- 新增独立的非敏感Environment pin，明确CLI路径及版本2.1.280，不依附于业务发布ExecStart。只重启自有Worker。
- 从新Worker实际进程/proc环境验证两个CLI设置，并由现有启动门禁验证二进制版本；Worker health/ready正常，应用build仍7a9088b。
- 正式前后端及独立Claude Gateway/Worker、GOST、Xray、Tunnel状态、PID和目录均未变化。没有迁移数据库、重置会话、改OAuth、清除聊天或构建APK。

## 后续发布门禁

发布前后必须同时核对：二进制实际版本/哈希、完整有效ExecStart、独立pin、运行进程最终环境、启动依赖版本验证及所选模型的最低CLI版本。只比较应用GitSHA、Worker健康build或systemd基础Environment不充分。后续业务发布不得移除独立pin或用旧内联变量覆盖它。

旧二进制和配置备份继续保留。不恢复旧数据库、不删除Session；若必须退回不支持Opus的CLI，应明确阻止Opus使用，不能把active/ready当作模型兼容成功。

## 验收

用户可在原对话继续发送一条普通消息，再验收一张小PNG/JPEG/WebP及一个小UTF-8文本文件。不需要重新登录，不需要新建聊天或原生Session。本次不主动替用户再次发送或触发付费模型；真实回复与视觉识别结果待用户验收。
