# 文件创造 V1：独立 PDF 运行单元

**这里是运行资料与示例，不会被后端自动安装或启动。** 2026-11-12 已在用户单独授权后受控安装，实际状态见 [发布记录](../../reports/artifact-creation-v1-20261111/production-release-20261112.md)。 后端没有 sudo、容器管理或任意执行模型代码的能力。未配置 `YANLAN_ARTIFACT_PDF_SOCKET` 时，PDF 明确不可用；MD/TXT 不依赖此服务。

渲染器使用 WeasyPrint 70.0（无 JavaScript 引擎），仅接受受限 HTML/CSS/内联 SVG。Node 校验和 Python 入口分别拒绝脚本、外部/本地资源；引擎 URL fetcher 也始终拒绝资源。HTML 不会作为公开静态文件或聊天预览返回。

## 上线前单独门禁

1. 确认生产空闲边界、数据库及附件备份与实际恢复；应用 0041，并用实际应用角色验证权限。实际 0041 发布验证见上述记录。
2. 独立、无登录用途的 `yanlan-pdf` 用户与组；空的、root 管理的 RootDirectory，只挂载公开运行库、锁定的 Python 依赖和已核验的 Noto CJK 字体。禁止挂载项目数据、home、模型/代理凭据、PostgreSQL 目录、Docker Socket 或整套 `/etc`。
3. `requirements.lock` 是 CPython 3.12 / Linux x86_64 的带哈希锁定文件。其他平台需重新解析、审计及验收，不能去掉哈希后声称等价。`test-requirements.lock` 仅是验收解析器，不进入生产。
4. `yanlan-pdf.service.example`、`.socket.example` 和 `.tmpfiles.example` 必须替换占位应用用户/组后审核；先配置私有 socket 目录归属，再启用 socket。不要给后端根目录、root secrets 目录或服务配置额外读权限。
5. 必须实际验证 non-root、NoNewPrivileges、空 capabilities、无网络出口、受限根目录及资源限制。开发阶段使用等效且包含 PID/网络/挂载隔离的真实 bubblewrap 测试沙箱；后续正式 systemd 验证见发布记录。不能把模板文件的存在当成生产隔离通过。
6. 健康接口只有在隔离检查、中文字体与 WeasyPrint/native 依赖加载成功后才可用。正式配置前需要再次生成并解析单/多页中文 SVG 样例。失败则保持 PDF 不可用，禁止 `--no-sandbox` 或让后端直接渲染 HTML。
7. 只将私有 Unix Socket 路径交给后端；无新公网端口或 DNS。文件创造组仍逐伙伴默认关闭，启用组不会授予 Bash/Write/Edit 或 Claude 原生文件权限。

## 资源及限制

正式运行目录还需提供与已固定 HarfBuzz 同版本的 **HarfBuzz-Subset** 原生库并保留版权信息。只在 renderer 的只读 native 目录提取，不升级共享系统库；校验官方包哈希和依赖兼容性。缺少此库时 WeasyPrint 会走较慢的 Python 字体子集路径，普通中文也可能触发既有 CPU 上限。不可通过放宽沙箱/资源上限来绕过；应实际验证原生子集可用和中文 PDF。2026-11-12 的受控补齐及测试见 [V1.1 发布记录](../../reports/artifact-v11-20261112/production-release.md)。

- 1 个在途渲染、8 个连接、排队深度 4；输入源码 512 KiB、JSON 信封最多约 1 MiB。
- 子进程 CPU soft/hard 8/10 秒，wall 20 秒，虚拟内存 512 MiB、48 FD、10 MiB 输出、最多 30 页。
- 私有 tmpfs 64 MiB；临时常规输出文件使 RLIMIT_FSIZE 真正生效，父进程只读取上限内字节。
- systemd 示例设置整个单元 MemoryMax 768 MiB、CPUQuota 100%、TasksMax 16、禁用 swap/核心转储。不是预留这些内存常驻；上线仍需检查总资源余量。
- 验收运行目录约 74 MiB Python 库、19 MiB 字体及 3.3 MiB 本机额外 native 库；测试用浏览器和 npm 缓存不属于生产渲染依赖。
- Unicode 文件名最多 180 字符 / 240 UTF-8 字节；只作下载建议，真实存储 key 随机生成。

## 可复现隔离验收

使用全新的本机 PG16 + pgvector 测试库，并明确提供 `TEST_DATABASE_URL`（127.0.0.1，库名以 `_test` 结束）及必要的 `TEST_DATABASE_NAME`。不从 SSH、正式 `.env` 或生产数据库回退读取。

```sh
npm ci --ignore-scripts
npm run build && npm run build:scripts
DATABASE_URL="$TEST_DATABASE_URL" node dist/scripts/migrate.js
python3 -m pip install --require-hashes --only-binary=:all: --target .artifact-runtime/site-packages -r ops/artifacts/requirements.lock
python3 -m pip install --require-hashes --only-binary=:all: --target .artifact-runtime/test-site-packages -r ops/artifacts/test-requirements.lock
# 在隔离开发机/临时 CI 安装 bubblewrap、Pango、Noto CJK 与 Playwright；不在生产自动安装。
python3 ops/artifacts/run-fixture-tests.py
python3 ops/artifacts/verify-samples.py
node tests/artifacts-migration.mjs
```

`run-fixture-tests.py` 是可信开发/CI 启动器：只把公开代码、依赖和字体拷进临时沙箱，以独立进程组启动非 root、断网的 bwrap；测试完成只停止自己创建的进程。不得把此启动器作为后端的 sudo 白名单。测试数据库的建立/停止由调用者负责。

## 回退

先撤销文件创造组授权（CAS 递增），等待正在发布的事务线性化完成；新行为 fail closed，已发布文件保留。运行新版回收器直至未完成草稿、失效租约及孤儿配额清理完成后，可退回基线代码，保留 0041 表、所有成品和原有附件/消息链接。只回退代码，不 DROP 新表，不恢复旧数据库覆盖新增聊天。渲染单元停用也必须另行审批，并确认无在途渲染。

参考：[WeasyPrint 安装及不可信内容安全说明](https://doc.courtbouillon.org/weasyprint/stable/first_steps.html)、[WeasyPrint API](https://doc.courtbouillon.org/weasyprint/stable/api_reference.html)、[bubblewrap 隔离边界](https://github.com/containers/bubblewrap/blob/main/README.md)。WeasyPrint 使用 BSD 许可，Noto CJK 使用 SIL OFL；生产打包需保留对应许可证。
