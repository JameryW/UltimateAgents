# UltimateAgents 管控台全面审查与修复报告

日期：2026-12-27  
范围：`/` 产品入口、`#/dashboard` 运营管控台的 11 个活动视图，以及登录、主题、键盘/命令面板、移动端导航、任务详情与治理读面。  
说明：本报告按多轮审查与发布持续追加；各轮提交、镜像与回滚记录见第 5、6 节，工作区原有的单主题开关、文档与截图改动全部保留。

## 1. 审查方法

- 逐模块源码审查：前端 React/TypeScript、Python Dashboard API、Rust gRPC/Gateway、NATS Worker、Docker/nginx 配置。
- 建立隔离运行环境：当前源码的 Dashboard API（独立端口、独立运行态目录与临时凭据）、临时 Vite 反向代理、本机 Gateway 与 Valen 决策服务；不改动原有 5173/8080 实例的运行数据。
- 静态门禁：`npm test`、`npm run build`、`npm run lint`、`git diff --check`、Rust `cargo check` / 定向单测、Python 定向 `pytest`。
- 真实浏览器回归（隔离无头 Chrome）：登录、主题持久化、错误凭据、键盘焦点与 IME、移动端 More 面板、退出/重登、实时遥测与真实 Valen 决策、Memory 写入/读取/删除、搜索状态更新、离线治理状态。
- 响应式扫描：11 个视图 × 1600 / 1024 / 390 px，共 33 个组合。

## 2. 修复内容

### 2.1 认证、会话与后端安全

- 认证状态探针失败改为 fail-closed，不再借 `connectionError` 直接进入管控台；新增状态重试、登录/状态请求 10 秒超时与可恢复错误。
- 会话到期由前端计时器清理 Dashboard 与 Gateway 凭据；gRPC 拦截器每次请求读取未过期的 Gateway capability。
- 退出登录/新登录会清空并重新拉取任务、事件、历史日志与治理状态，避免上一会话数据泄漏和第二次登录不刷新。
- 密码轮换始终使旧会话失效（即使配置了独立 `DASHBOARD_SESSION_SECRET`）。
- 登录增加按客户端滑动窗口限流（5 次失败/300 秒，429 + `Retry-After`）、64 KiB 请求体上限与长度校验。
- 无密钥部署默认仅允许直连回环读；CORS 不再默认 `*`，只接受显式配置的来源；API 默认绑定 `127.0.0.1`。
- SSE 改为 `POST /dashboard/api/stream/ticket` 换取 30 秒、一次性、容量有界的短期票据；长期/静态 token 不再以任何形式接受在 URL 中，旧 `?token=` 兼容路径已移除。
- SSE 订阅在 NATS 晚连接后仍能接收事件；队列溢出标记重同步，下一轮强制发送完整快照。
- 治理写入的 principal/操作者固定为配置的 operator，不再信任请求体自报的 `principal_id`/`by`。
- 事件历史改为读取 NATS 流的最新尾部窗口（≥5000 条场景已测），并返回截断/扫描元信息，不再冻结在最旧 5000 条。
- 仓库、trend、alerts 与完整 SSE 快照的同步 SQLite/文件 I/O 移入线程；500 响应不再回显内部异常路径与 SQL 细节。
- Effects 过期租约过滤与总数统计在分页前完成，并校验 cursor 与查询范围一致。

### 2.2 任务、事件与状态一致性

- Worker 任务事件带上产生时间；Gateway 增量转换缺失时间时补齐，并保留 JSON 字符串原值，不再二次加引号。
- 前端事件去重改为内容键/重放键，同类型不同进度事件不会因时间戳为空或相同而被吞掉。
- 重试事件（`retry`、`recoverable`、`subtask_retry`/`subtask_retrying`/`subtask_retried`）统一处理；自动重试期间父任务不再误显示为失败，显式重试会重置旧的 failed 子任务。
- 暂停/终态防护晚到事件；任务完成度只看真实状态，步骤完成不再被当作整个子任务完成；聚合进度按全部已知子任务计算（缺失百分比的未完成项计 0）。
- 乐观 pause/resume/cancel 回滚只撤销自己那次变更，保留原时间戳；权威事件已更新状态时迟到失败不会覆盖新状态。
- `worker_id` 与 `assigned_worker` 双读；Output Files 同时识别 `path/file_path` 与 `type/change_type`。
- REST 历史事件保留顶层 `task_id`/`subtask_id`，并规范化时间戳；历史与实时副本可正确去重。
- WatchTask 立即发送轻量 `heartbeat`，静默空集群也能及时完成 gRPC-Web 握手；前端忽略该心跳；旧 Gateway 静默流场景下，成功的 unary 调用也会把传输标记为已连接。
- 任务筛选在选项消失时自动清除；活跃任务时长显示为当前耗时而非“距上次更新”；命令面板 submit/run 解析非空 project，不再必然失败。
- 旧/重放事件不再触发新 toast。

### 2.3 实时决策工作室（Valen）

- 只有内置演示帧会自动提交一次；用户上传的图片不会在模型上线后自动带着默认指令提交。
- `/decide` 使用 fail-closed 写权限；12 MiB 请求信封在流式读取阶段限长，早于 JSON/base64 解析。
- 图片先做结构校验：魔数、PNG/JPEG/WebP 容器、`verify()`、单边 16384 px / 4000 万像素上限，拒绝损坏文件与解压炸弹；不提前物化整张位图。
- 决策响应严格校验命令白名单、动作与命令链一致性、像素/置信度/阈值/回退原因，不再把畸形响应展示为绿色 READY。
- 上传、恢复历史、刷新轮询与提交均有 generation/AbortController 防护；可选 sessions 失败不再清空健康 overview。
- 模型 `load_error` 进入 UI；客户端状态探针 7 秒、决策 125 秒超时并在卸载时中止。
- nginx 显式允许 16 MiB 请求体，避免默认 1 MiB 截断 8 MiB 截图。
- 本机 media 默认地址改为 `http://localhost:50052`，兼容 Windows `[::]:50052` 绑定；Docker Compose 为 API 注入可用的 gateway/Valen 地址与 `host-gateway`。

### 2.4 检索、记忆、推理、文件与指标

- Memory：删除使用当前展示条目的 key/scope 快照，不再误删编辑中的另一个 key；作用域/ID/Key 改变会清除旧条目与确认状态；支持 reference URI/描述、code 语言、diff 文件路径的读写展示；任务作用域语义搜索通过 gRPC proto 的 `task_id` 和 Rust `MemorySearchScope::Task` 在存储查询阶段真正过滤，前端的 scope 过滤保留为防御层，不再受 64 条候选池限制。
- Inference：operations 读取并跟随 `next_cursor`（最多 5000 条，超限明确警告），恢复队列不再只看前 100。
- FileBrowser：不再用路径是否带点猜文件/目录，改为文件/目录回退探测；加载失败清除旧条目并显式报错；仓库 RPC 增加 30 秒 deadline/Abort；未知 `localPath` 不再以空串覆盖已存路径。
- Search：查询/过滤器/返回值数量变更立即失效旧结果，空结果文案引用已提交的查询，语言过滤按逗号/空白拆分并小写。
- 指标图表修正 cluster utilization 二次乘 100、任务趋势分桶越界与 CSV 导出使用所选区间数据（这些组件当前未挂载到主导航，但缺陷一并修复）。

### 2.5 治理、审批、待办、收据与审计读面

- Rust ApprovalStore 去掉 512 条固定扫描上限：查找/消费/过期/列表/导出可看到任意 key 顺序后的记录；真实存储按 state 字段过滤。
- 已拒绝/过期/已用审批再次申请时创建新的 pending 世代（新 ID、`created=true`），进行中的重复申请仍幂等。
- Attention 工作台/容量计数/按 case 查询基于存储层“未解决”集合，不再被前面大量已解决记录截断；kind/case 过滤在截断前完成。
- 审批面板只拉待审批队列，不再被已决历史挤掉；第一页满时显示 `N+`/截断提示，不冒充完整总数；失败读取不再同时渲染空队列；`isOffline` 只匹配真实离线/治理桥不可用。
- 审批列表/CSV 导出新增稳定 cursor（`ListApprovalsRequest.cursor` → `ListApprovalsResponse.next_cursor`）：按 `(requested_at desc, id asc)` 锚点翻页，导出过程中 pending 行被审批/拒绝不会让剩余行被 offset 跳过；旧 offset 客户端仍保持兼容，混合版本自动回退。
- 审批请求响应传递 `created`，只有确实新建了 pending 请求才显示成功文案。
- 待办/审批轮询与本地决策增加 generation 防护，迟到轮询不会把刚审批/已解决的行改回旧状态；断开时计数清空。
- Effects 选择非 RECONCILING 状态时自动清除 `stale` 过滤，避免永久 400。
- Workflows 捕获 `OverflowError`/非有限数值；Knowledge 存储查询异常返回错误而非假装零记录；决策/上下文清单超范围时间戳不再导致 React 崩溃；replay 时长四舍五入归整（119600 ms → `2m 00s`）；后续分页缺 `total` 时保留已有累计总数；畸形 200 列表返回 `invalid_payload`；移除知识读面 URL 携带 token 的遗留能力。

### 2.6 外壳、可访问性、键盘与移动端

- 单按钮主题切换（登录页、产品页、管控台）文档与测试对齐；登录/刷新后主题持久化。
- 帮助层打开自动聚焦、Tab 焦点圈定、Esc 关闭并还焦点；移除未实现的“Tab 面板 / ↑↓ 主操作”等虚假帮助项。
- 命令面板补全 combobox/listbox/option ARIA、Tab 焦点陷阱、IME 组合输入保护（组合中的 Enter/Esc 不执行/关闭）。
- 移动端 More 面板新增退出登录入口；桌面退出按钮增加可访问名称；≤620 px 主题按钮保持可见。
- 命令行防重入（busy ref）、IME Enter 保护；命令面板刷新走统一错误处理和提示；首次 hash 规范化使用 `replaceState`，不制造重复历史项。
- 任务激活自动聚焦恢复（App 传未回退的原始选择）；概览健康状态不再用“部分组件健康”掩盖 degraded，缺失进度不再编造 35%。

## 3. 验证证据

| 验证 | 结果 |
|---|---|
| Dashboard Node 单测（`npm test`） | **341 passed / 0 failed**（隔离 Vite SSR 测试服务器） |
| TypeScript + Vite 构建（`npm run build`） | **通过** |
| ESLint（`npm run lint`） | **通过（0 error / 0 warning）** |
| Python Dashboard/治理/实时 API 定向套件（含新增加固、撤销与运行中取消测试） | **407 passed / 3 skipped** |
| Python Worker/实时策略相关定向套件 | **120 passed / 3 skipped** |
| Rust `uc-engine` governance 单测（no-default-features） | **131 passed**；另 memory + approval cursor 定向 **41 passed** |
| Rust `uc-grpc` 定向单测（attention / approval service / task scope / 增量事件 / WatchTask 心跳 / Gateway 鉴权与撤销） | **8 + 6 + 1 + 1 + 1 + 12 = 29 passed** |
| Rust `cargo check -p uc-grpc` 与 `--features messaging` | **通过** |
| 改动 Rust 文件 `rustfmt --check` / `git diff --check` | **通过** |
| 真实浏览器 E2E 流程 | **42 / 42 通过** |
| 响应式全视图扫描（11 × 1600/1024/390） | **0 页面/主区横向溢出、0 控制台异常、0 卡在 Loading** |

## 3.1 后续加固验证（同日续）

在首轮报告之后继续关闭了以下边界并复测：

- **Memory 任务作用域**：新增 proto/Rust/前端回归；`uc-engine` memory + approval 定向 **41 passed**，`uc-grpc` 任务 scope 转换 **1 passed**，前端 Memory helper **通过**，`npm run build` / `npm run lint` 通过；`uc-engine --features storage` 与 `uc-grpc --features messaging` 编译通过。
- **SSE 旧 query token 移除**：Dashboard 认证/流/登录/收据回归 **60 passed**；长期 token 放在 URL 的 stream 请求返回 401，Bearer header 与一次性 ticket 仍可用。
- **审批 cursor**：Rust `uc-engine` cursor 状态变更不跳行、非法 cursor 拒绝；`uc-grpc` approval service **6 passed**；Python 审批/加固 **34 passed**；`ListApprovalsRequest`/`ListApprovalsResponse` 的 TypeScript 绑定已重新生成。
- **测试稳定性**：全量 Node 套件并行启动多个 Vite SSR 测试服务器时，默认 HMR 会争用 24678 端口并偶发卡住；已将测试服务器统一设为 `hmr: false`，全量 **338 passed / 31.1s**，可重复完成。
- **Gateway 二进制与本地运行**：使用默认全部 features（storage / indexing / messaging / scheduler / media）重新构建成功（2m56s），产物 `target/followup-gateway/debug/uc-grpc-server.exe` 已替换 `target/debug/uc-grpc-server.exe`；旧二进制备份为 `.tmp/uc-grpc-server.pre-followup.exe`。本机 Gateway 已用新二进制重启（PID 4756，监听 `[::]:50051` / `[::]:50052`，32s 就绪），在真实 `http://localhost:50051` 验证：WatchTask 首个响应即含 77 字节 `heartbeat` / `stream_ready`；Memory 写入 task-a、task-b、project、global 四条后，四种 scope 搜索各自只返回对应条目，测试条目已在结束时删除。经现有 Vite `:5173` 代理请求 WatchTask 也立即收到心跳。
- **本机 Dashboard API / UI 运行态**：已用原预览配置（`admin` 本地预览凭据、`USERPROFILE/HOME=.tmp/rt-home`、`UC_MEDIA_GATEWAY_URL=http://localhost:50052`、`--no-nats`）重启 `:8080` 进程，载入本轮所有 Python 修改；并恢复 `dashboard` 的 Vite dev `:5173`。实测登录成功、ticket 签发 200 且 `Cache-Control: no-store`、一次性 ticket 打开 SSE 返回 200 并收到首个 `update` 快照、同一 ticket 重放 401、旧 `?token=` 打开 stream 返回 401、`/dashboard/api/realtime/overview` 显示 Gateway/Valen 均可达且模型已加载、`/realtime/sessions` 200。经 `:5173` 代理调用 WatchTask 立即收到 `heartbeat`，`/dashboard/api/auth/status` 正常返回 `auth_required=true`。
- **Valen 等待队列有界与断开取消**（后续）：`InferenceGate` 对单一 GPU 推理槽实施 FIFO 准入，默认最多 8 个等待者（`--max-pending` / `UC_DECISION_MAX_PENDING`，0 表示不允许排队）。等待中的 HTTP 客户端若断开，socket EOF 会在 100ms 轮询内取消，永远不会进入 `model.predict`；队列满返回 429 `inference_busy`，Dashboard 代理映射为 429 `decision_busy`。**已经进入同步 `model.predict` 的推理仍不可抢占**，这是同步推理模型的剩余边界。新增 4 个队列/断开/429 回归；决策策略 + 实时 API 定向 **44 passed / 3 skipped**，相关认证/加固/审批/stream 合并套件 **97 passed / 3 skipped**，变更 Python 文件 Ruff 检查全部通过。本机 Valen 已用新代码重启并重新加载 4-bit 模型，真实 `/dashboard/api/realtime/decide` 返回 200 且生成 `computer.click` 决策（约 1.18s）。
- **Gateway 短时签名 capability（关闭静态 bearer 浏览器暴露）**：Dashboard 登录不再返回静态 `UC_DASHBOARD_TOKEN`，而是返回独立域分离、短时有效的 `ugw1.<payload>.<signature>` capability（默认 15 分钟，`DASHBOARD_GATEWAY_TOKEN_TTL_SECONDS` 限制 60–3600 秒）。Rust Gateway 用同一密码指纹/签名密钥推导规则验证 HMAC、`v:1`、`aud:"gateway"`、`sub`、`iat/exp` 与最大 TTL；密码轮换同时作废 Dashboard 会话与 Gateway capability。静态 `DASHBOARD_PASSWORD` / `UC_DASHBOARD_TOKEN` 服务端 bearer 继续兼容自动化，但浏览器登录/刷新响应均不包含它们。`POST /dashboard/api/auth/gateway-token` 允许有效 Dashboard 会话换取新 capability（`no-store`）。前端持久化 `uc_gateway_expires_at`，到期前 60 秒自动刷新、失败 15 秒重试、旧空 Gateway token 登录后自动升级，并在退出/会话到期清理全部四个键。Compose 两个 gateway profile 均补充共享凭据与 TTL 环境变量，中英文 README、Dashboard README 与 `.env.example` 已更新。
- **Gateway capability 验证证据**：Rust `auth::tests` 当时 **11 passed**（含 Python 生成的固定 token 跨语言向量、过期/篡改/错误 subject/密码轮换拒绝、静态 token 或 capability 二选一通过）；`cargo check -p uc-grpc-server` 与全默认 features 构建通过。Python/治理/实时/Valen 全量定向套件 **400 passed / 3 skipped**，前端全量 **340 passed**，`npm run build` / `npm run lint` 通过。真实浏览器 E2E：UI 登录后 localStorage 为 `ucs1.…` + `ugw1.…`、到期时间为未来、gRPC 与 Dash 同时 connected；将 Gateway 到期时间调到 60.5 秒后刷新页面，页面在保持两路连接的同时自动换取新 `ugw1.…`（token 与到期时间均更新），刷新阶段与控制台零错误；退出后 localStorage 清空。真实 Gateway 验证：无 Authorization 与错误静态密码作为 bearer 均返回 gRPC `16 unauthenticated`，签名 capability 可完成 unary，并经 `:5173` 代理打开 WatchTask 立即收到 74 字节 heartbeat；刷新端点返回新 `ugw1.…` capability。该阶段本机 Gateway 已切换构建（当时 PID 7252），旧二进制备份 `.tmp/uc-grpc-server.pre-capability.exe`；Dashboard API 重启载入新登录/刷新逻辑。
- **退出登录即时服务端撤销（后续）**：Dashboard 会话与 Gateway capability 都新增随机 `jti`；每个 Gateway capability 还携带所属会话的 `sid`（即会话 `jti`），因此同一登录历次刷新出的所有 capability 都随该会话一起失效。新增 `POST /dashboard/api/auth/logout`：验证当前 Dashboard 会话与请求体中的 Gateway capability 签名后，仅把 token id + unix expiry 追加到共享 `UC_AUTH_REVOCATION_DIR/revoked-tokens.log`（0600，不含 token/密码/签名）；返回 `{"revoked": n}`，未配置共享目录时明确返回 `revoked: 0` 而不宣称已撤销。Python API 的 `_credential_valid` 立即拒绝被撤销会话；Rust `RevocationList` 按文件长度/mtime 自动重载（无需重启 Gateway），AuthInterceptor 检查 `jti` 与 `sid`，静态自动化 bearer 不受影响。前端 `useAuth.logout` 使用 `keepalive` 尽力提交会话与当前 capability 后立即清理本地；刷新阶段旧 capability 也由 `sid` 撤销。Compose 为 Gateway/API 挂载同一个 `uc_auth_revocations` 命名卷并设置 `UC_AUTH_REVOCATION_DIR`，worker entrypoint 将卷 chown 给 `ucworker` 以允许 API 写入；中英文 README、Dashboard README、`.env.example` 已说明共享目录与 TTL 回退。Rust `auth::tests` 增至 **12 passed**（新增撤销不误伤静态/其他会话、`sid` 覆盖刷新 token）；Python 撤销/登录/Compose 定向 **38 passed**，全量 **405 passed / 3 skipped**；前端全量 **341 passed**、`npm run build` / `npm run lint` 通过。另修复 Python base64url 签名非规范尾位校验，伪造最后一位不再因解码等价而误通过。真实浏览器 E2E：登录→刷新得到新 `ugw1.…`→退出后本地四键清空，服务端立即把原会话标为未认证、刷新接口 401、刷新前与刷新后的两个 capability 都被 Gateway 拒绝为 gRPC `16`；再次登录得到全新会话/capability 且两路 connected，刷新与退出阶段控制台零错误。裸 gRPC 实测同一流程：退出返回 `revoked: 2`、旧 capability WatchTask 由心跳变为 `16 invalid bearer token`、第二次登录的新 capability 仍立即收到 77 字节 heartbeat。当前本机 Gateway（PID 29512）已切换撤销构建，备份 `.tmp/uc-grpc-server.pre-revocation.exe`；API 监听进程 PID 8636（父 PID 36136），Vite `:5173` PID 28212，Valen PID 37112。
- **撤销日志磁盘自压缩（后续）**：`AuthRevocationStore.revoke` 改为跨线程的写锁 + 跨进程文件锁（Windows `msvcrt.locking` / POSIX `fcntl.flock`），在锁内重新读取磁盘并与新撤销合并，清除过期与格式损坏条目，以 0600 临时文件 + `fsync` + `os.replace` 原子重写日志，避免多 worker 覆盖彼此撤销记录；最多保留尚未过期的有效 token id。Rust Gateway 读取协议保持不变，仍按 mtime/长度自动重载。定向测试验证压缩后仅保留第二个有效条目并丢弃过期/畸形行；定向 **38 passed**，最终全量 Python **405 passed / 3 skipped**，变更文件 Ruff 与 Python 3.9 兼容检查通过。真实运行态验证：先向共享日志注入 1 条过期和 1 条畸形记录（压缩前 6 行），退出返回 `revoked: 2`，旧 capability 立即变为 gRPC `16`、会话变为未认证，日志压缩后仍 6 行但全部为 32 位有效 id，过期/畸形记录为 0，文件 264 字节。API 已重启载入压缩实现，当前监听 PID 16080（父 PID 7052）。
- **仓库守卫（本轮补测）**：`check-py39-compat`、`check-line-endings`、`check-spec-refs`（结构门禁通过，23 条 advisory stale 为既有基线）、`check-docs-numeric-pins`、`check-exception-swallow-reasons`、`check-test-tempdirs`、`check-subprocess-timeouts`、`check-async-task-hygiene`、`check-readme-ci-table` 全部通过；另将 `.gitignore` 末尾两条既有 LF 规范为其余行一致的 CRLF，使行尾守卫恢复通过。`git diff --check` 通过。
- **Valen 运行中推理协作取消（后续，已验证真实 GPU）**：`InferenceGate.slot` 在持有推理槽期间启动退出监测线程；检测到客户端断开后设置 `cancel_event`。`ValenDecisionEngine` 在每个匹配的 `Qwen3_5DecoderLayer` 上临时注册 forward pre-hook，在下一层前抛出 `InferenceCancelledError` 中止当前 forward；结束后 `finally` 移除全部 hook。HTTP 处理器区分排队取消与运行中取消并分别计数，`/health` 返回 `supports_cancellation`、`cancellable_layers` 以及 `inference.{busy,pending,max_pending,cancelled_waiting,cancelled_running}`。不改上游模型文件或权重。新增 2 个回归：真实 HTTP 客户端在推理进行中关闭连接后，可取消的阻塞引擎收到事件并释放槽位，下一请求立即 200；伪 PyTorch 模块验证仅匹配 decoder layer、取消后异常正确传播且 hook 全部清理。另用工作机的真实 PyTorch 运行探针（32 个带 50ms forward 的 decoder layer）验证：事件设置后 **34ms** 内从运行中的 forward 抛出取消，总耗时 156ms（完整 forward 需约 1.6s），`_forward_pre_hooks` 清理为 0。Python/实时/撤销定向 **50 passed / 3 skipped**，最终全量 **407 passed / 3 skipped**，变更文件 Ruff 与 py39 守卫通过。为让本机（Windows、可用内存紧张）能重载模型，新增仅 Windows 生效的 `_paced_model_materialization`：在 transformers 的 on-the-fly 量化加载期间包装 `_materialize_copy`，逐个张量读取 PySafeSlice 元数据并写点 flush 到 stdout（实测 774 张量），结束/异常时 `finally` 还原上游函数；用于规避 transformers 5.14 / PyTorch 在本机同步物化时的原生访问冲突，非 Windows 不生效。**真实 GPU 验证**：加载成功且 `loaded=true quantization=4bit supports_cancellation=true layers=32`；正常基准 **954.1ms** 返回 200 `click`；在 `inference.busy=true` 后再运行 300ms 时断开客户端，**66ms 后** `cancelled_in_forward` 0→1、`cancelled_running` 0→1，`cancelled_before_forward` 与 `cancelled_after_forward` 均为 0，证明是在 decoder layer forward 内被协作取消，客户端收到 AbortError 且无响应；随后立即发出的正常请求 **729.6ms** 返回 200 `click`（`computer.move → computer.click`），`busy=false/pending=0`，证明 GPU 推理槽已提前释放并可立即复用。
- **Valen 真实 GPU 加载故障与恢复（已解决）**：为本轮代码切换而停止原 Valen 进程后，模型加载在约 22% 权重处多次以 Windows `0xC0000005` 退出（4bit/8bit、原始 auto、`expandable_segments`、脚本与内联 launcher 均复现）；用完全不导入本项目 `decision_server` 的上游最小 `AutoModel.from_pretrained` 探针同样在 22% 退出，因此不是本轮 hook 代码导致。两个 safetensors 分片长度/头部校验完整、CUDA 基础张量运算成功、GPU 显存空闲；主机可用物理内存仅约 2–4GB，判断为环境资源/驱动级加载问题。**恢复结果**：加入 Windows paced materialization 变通并重试后加载成功；当前 Valen `:8088` 健康（PID 31880，4bit，`supports_cancellation=true`，32 层），Vite `:5173` 已恢复（PID 36396，API/Gateway 在线），真实 GPU 取消探针通过（见上）。该故障根因通过 `faulthandler` 定位到 PyTorch `UntypedStorage.__getitem__` / transformers `_materialize_copy`；直接上游探针与逐张量 flush 探针帮助区分了环境加载问题与本项目 hook 逻辑。

真实浏览器中额外确认：

- 错误密码显示通用错误；正确凭据登录后 gRPC 与 Dash 均显示 `connected`，离线 preview 数据消失。
- 登录/管控台主题切换、刷新持久化、刷新后保持登录均正常。
- 帮助与命令面板焦点进入/圈定/恢复、IME Enter 不执行均正常。
- 实时工作室同时显示 Valen 模型在线与 Gateway media 在线；演示帧实际返回 `ACTION APPROVED` 的 `computer.move → computer.click` 决策（884 ms）。
- Memory 对真实 Gateway 执行写入 → 读取（内容与作用域正确）→ 删除，全部成功且无控制台错误。
- 断网治理视图显示明确 Offline 提示，不再同时显示“Worklist clear / No approvals waiting”。
- 390 px 下 More 面板可打开、锁定焦点、选择二级视图；退出登录清除两个 capability；重新登录触发新一轮 `ListWorkers` 初始拉取。
- 扫描中唯一的非 2xx 是隔离环境未接 NATS 时治理读面的预期 503；均由 UI 显式显示为 Offline，不渲染虚假空队列。

## 4. 已知边界（非阻断项）

- Valen 运行中取消通过 decoder-layer 协作 hook 实现，依赖上游层类名 `Qwen3_5DecoderLayer`；若模型结构改名会自动禁用（`supports_cancellation=false`）并退回完成后再释放。单个层的原生 GPU kernel 无法在中途抢占，只能在层边界取消；真实 GPU 已验证断开后 66ms 在 forward 内取消、槽位释放且下一请求 729.6ms 正常完成。当前 `:8088` 在线（PID 31880）；Windows 加载使用 paced materialization 变通，本机低内存时加载仍可能偶发失败需要重试。
- 浏览器已不再暴露或保存 Gateway 静态 bearer；显式退出会即时撤销该登录的全部已刷新 capability 与 Dashboard 会话。若自定义部署未给 API/Gateway 配置同一个 `UC_AUTH_REVOCATION_DIR`，或浏览器离线未能发出 logout 请求，则仍由短 TTL/密码轮换兜底（最长 15 分钟），API logout 会如实返回 `revoked: 0`。撤销日志现在每次写入都会在跨进程锁内原子重写、清理过期/损坏条目（见后续小节），不再无限追加；静态自动化 token 仍按共享密钥模型工作，需要轮换环境变量才能撤销；旧版 Gateway/API 混合升级时必须先升级 Gateway。
- 本次浏览器环境使用隔离空集群，无已索引代码库，因此 Search 验证到“提交成功、无结果状态正确、修改查询会清除旧结果”，未在该环境验证真实命中；FileBrowser 的真实索引命中同样由组件/接口单测覆盖。
- 运行态说明：本机 Gateway（PID 29512）与 `:8080` 上的 Dashboard API（监听 PID 16080，父 PID 7052）均已切换到最新代码/二进制并通过真实请求验证；Vite `:5173` 在线（PID 36396）；Valen `:8088` 已恢复在线（PID 31880，4bit，32 个可取消 decoder layers，`cancelled_in_forward=1` 已验证）。生产已通过源站 rootless Podman 从新源码/构建产物发布，详见第 5 节；本机 Windows 未直接构建 Docker 镜像。

## 5. 发布记录（2026-12-27）

- **Git/CI 发布快照**：首个发布提交 `a46f2adf`（`feat(dashboard): harden operations and add enterprise governance`，175 文件）已推送 `origin/main`；随后并发完成的 enterprise 会话管理与知识版本差异审查通过回归并提交 `c0cbc18a`（`feat(enterprise): add managed sessions and knowledge revision review`，14 文件），已再次推送。生产代码快照为 `c0cbc18a`，其后仅追加本发布记录文档提交。提交前 Node 全量 **353 passed**、`npm run build`/`npm run lint` 通过；Python dashboard/实时/治理/Valen **407 passed / 3 skipped** + enterprise **64 passed**；第二提交前 enterprise Python **70 passed / 1 skipped**、enterprise UI **12 passed**，较宽回归 **184 passed / 4 skipped**。
- **生产拓扑**：public `agents.jameryw.dev` → DO edge nginx `142.93.21.26` → 源站 `124.222.128.205` nginx → `uc-ui:18081` / `uc-api:18080` / `uc-gateway:15051`（rootless Podman `uc-net`）。发布/备份目录位于源站 `/home/ubuntu/uc-deploy-20261227`、`/home/ubuntu/uc-deploy-20261227b`；旧容器保留为 `uc-*-pre-20261227` / `uc-*-pre-20261227b`，旧镜像标签 `pre-20261227` / `pre-20261227b` 可回滚（Gateway 旧镜像 `6d18d887913d`、首个新 Gateway `4f906e2c9a0c`、现行 API `b09d6978500f`、现行 UI `82e694698f54`）。
- **Gateway 构建与发布**：在源站用 rustup（rsproxy 镜像）安装 Rust stable 并从 `c0cbc18a` 对应源码执行 `cargo build --release --locked -p uc-grpc-server`（10m25s）。直接编译产物依赖 GLIBC 2.39，不能放入旧 Debian bookworm 镜像；改为基于 `ubuntu:24.04` 安装 `ca-certificates/libssl3` 的运行时镜像 `localhost/uc-gateway:audit-20261227`（含 capability/revocation 标记校验）。生产 Gateway env 从旧容器派生并仅新增：共用 `UC_DASHBOARD_TOKEN` 作为签名/静态凭据、`DASHBOARD_USERNAME=admin`、`DASHBOARD_GATEWAY_TOKEN_TTL_SECONDS=900`、`UC_AUTH_REVOCATION_DIR=/var/lib/ultimateagents/auth-revocations`、`UC_SHORT_TERM_BACKEND=memory`、`UC_MEDIA_DISABLED=1`；挂载 rootless 命名卷 `uc-auth-revocations` 到 Gateway/API。新 Gateway 启动约 51s（Qdrant/PG 不可用重试后安全回退内存，TiKV 已由 memory 开关跳过），认证门禁生效。
- **API/UI 发布**：新 API/UI 镜像由生产已有的 `uc-api-slim:latest` / `uc-dashboard:rollback-20261213` 作为底座，仅叠加经过测试的新 `ultimate_agents` 源码与 `dashboard/dist`，不依赖本机 Docker；先发布 `20261227`，再为第二提交构建 `20261227b` 并滚动重启 API/UI。生产公开首页已切换到新前端入口脚本（构建哈希 `BeFNToVj`）与样式（`XOi6O-YG`），`/dashboard/api/auth/status` 200。
- **边缘/源站 nginx**：源站 `agents.jameryw.dev.conf` 移除旧的静态 token map 拦截，改由新 Gateway 校验 signed capability/静态 bearer/jti 撤销（备份 `backup/agents.jameryw.dev.conf`）；公开无认证 gRPC-Web 返回 `grpc-status:16 missing Authorization header`。同时发现 DO edge 默认 buffering 导致新 Gateway 小帧 gRPC-Web 流在公开入口超时；已在 DO edge `location /` 设置 `proxy_buffering off` / `proxy_cache off` / `proxy_request_buffering off`（备份 `/root/nginx-domain-backups/agents-streaming-20261227T074952Z/`，`nginx -t` + reload）。修复后公开 WatchTask 首帧 **0.39s / 77 字节 heartbeat**；源站直连为即时有头。
- **生产端到端验证**：使用生产 `uc-api.env` 中的密钥在公网 HTTPS 执行（不打印 token/secret）：登录返回 `ucs1.…` 会话 + `ugw1.…` capability，expires_in=900，响应不含静态 secret；会话认证 true；cap1 与刷新后的 cap2 均可通过公开 Gateway 执行 ListTasks（HTTP200，27 字节响应帧、无 grpc-error）；logout 返回 `{"revoked":2}`；随后会话 status=false、refresh 401，cap1 与 cap2 均返回 gRPC `16 invalid bearer token` / 0 字节；静态自动化 bearer 仍可 ListTasks；重新登录得到不同会话/capability 且新 capability 可正常调用。第二次 API/UI 滚动发布后同一生产 E2E 再次全部通过。

## 6. 第二轮独立复审（2026-12-27 晚间）

- **范围与方法**：对提交 `c0cbc18a` 的企业目录会话/知识版本差异改动做并行只读审计，并运行完整 `pytest tests/python`、完整前端 `npm test`/build/lint、Ruff、py39 与全部仓库守卫。初次全量 Python 结果 **5462 passed / 122 skipped / 11 failed**：业务测试 0 失败，11 项均为本轮新增文档/二进制资产导致的基线计数漂移及一处报告把构建文件名当仓库路径的误报；随后逐项修复/对账，相关宽回归 **243 passed / 4 skipped**，前端全量 **358 passed**，build/lint 通过。
- **HIGH 修复：知识草稿删除 TOCTOU**：`delete_entry` 原先把发布/归档/待评审检查放在删除事务之外，另一请求在检查后发布即可让随后的版本核对通过并删除已发布条目。`RuntimeState.delete` 新增 `guard` 回调，在 SQLite `BEGIN IMMEDIATE` / PostgreSQL 行锁内读取当前行后执行；草稿删除的完整生命周期检查移入 guard，失败抛 `delete_published_forbidden`。回归在初始快照后、真实删除前插入提交→批准→发布，确认已发布条目与线上 v1 保留。`RuntimeState` 同时增加 guard 拒绝不改数据、guard 通过才物理删除的单元测试。
- **HIGH 修复：委派管理员目标权限 TOCTOU**：`update_user`、`reset_password`、`revoke_user_sessions` 与 `revoke_session` 在串行化写事务内以当前目标账户重新计算有效 principal 并检查 `target_out_of_scope`；`delete_role` 也补上编辑角色已有的“不能操作高于自身权限角色”保护，并在删除 guard 中再次检查是否仍被分配。新增回归在操作预检之后并发把目标提升为更高角色，确认委派管理员无法重置其密码、停用/撤销账户、撤销新设备会话或删除高权限自定义角色；既有正常管理路径全部通过。
- **MEDIUM 修复：会话注册表有界与可分页**：每个账户最多 **50** 个未过期注册设备，成功登录后按到期时间淘汰最旧记录且保护新会话；退出释放名额；每用户扫描上限使用 `SESSION_SCAN_LIMIT`。`GET /access/sessions` 增加 `cursor`/`next_cursor`（`expires_at:id`，非法游标返回 400 `invalid_cursor`），所有 live rows 的 `total` 不被页大小截断；前端 Access 面板“加载更多会话”按游标拼接并按 id 去重，总数列显示真实总数。测试覆盖 55 次登录仅保留最新 50、前 5 个 token 失效、另一账户不受影响、退出后再登录不额外驱逐，以及 4 个会话以 limit=2 稳定分页/排序/非法游标拒绝。
- **MEDIUM 修复：归档知识仍可经历史接口读取**：只读角色在条目归档后虽 `get_entry`/search 均隐藏，仍能按 id 调 `list_revisions`/`get_revision` 读取 retracted/superseded 历史全文。两条历史读路径现在对无 working 权限的读取者统一返回 `knowledge_entry_not_found`；知识管理员/作者/发布者仍保留历史以支持恢复与审计，回归覆盖 v1/v2 历史隐藏与经理读取。
- **MEDIUM 修复：大文档修订差异错误与渲染无界**：原 fallback 在裁剪公共前后缀前触发，并把全部旧/新行标为移除/新增；5001 行相同文档被报为整篇替换，25000 行左右的一字符行文档可能生成近50000个 `<li>`。`diffLines` 现先裁剪公共前后缀，再用 LCS；超过上限时仅保留每侧前 **200** 行变更，并返回 `omitted` 数量，界面明确提示省略行数。新测试覆盖 5001 行相同/稀疏编辑、15200 行公共上下文+大幅替换、合法 50KB 字符级最坏情况的渲染行数（<410 行），并通过 3000 组随机重建/LCS最优性/5000 组前期性质测试。
- **MEDIUM 修复：修订预览迟到响应串条目**：`openRevision` 现在以 `AbortController` + 单调 request-id 绑定所点条目，切换条目/编辑/刷新/执行其他动作会立即中止并使旧请求失效；迟到响应不能把条目 A 的历史预览挂到条目 B，旧请求也不会提前清除新请求的 loading 状态；加载期间历史按钮禁用。
- **MEDIUM 修复：空项目作用域被静默扩为全局**：Access 用户编辑器不再把空白/纯逗号字段转成 `["*"]`；空作用域被表单拒绝，显式 `*` 不能与具体项目混用，含系统级权限的角色必须显式填 `*`。避免编辑时无意把项目级知识权限扩成全项目范围。
- **LOW 修复：临时密码轮换后的 React 认证计时器**：密码更新返回的新 `uce1.…` bearer 写入 localStorage 后发出同标签页 `uc-auth-session-updated` 事件；`useAuth` 更新 token/expiresAt/expiresIn/Gateway 到期状态，旧会话的定时器不再提前登出刚轮换的新会话。与并发加入的“临时密码首次登录强制改密门禁”UI/后端一起通过前端全量及企业 API 回归（临时密码未轮换前其它治理路由返回 403 `password_change_required`，改密后恢复）。
- **LOW 修复：Unicode 数字版本路径**：`revisions/²`、阿拉伯-印度数字等 `.isdigit()` 为真但 `int()` 失败的路径现在按 ASCII 数字校验并返回 400 `invalid_version`，不再落入 500。
- **基线守卫对账**：修正报告中的构建文件名误报；`test_check_line_endings` 基线更新为当前 **3252 tracked / 3173 text / 79 binary + 1 gitlink**；spec-ref census 更新为 **320 refs / 240 located / 217 OK / 23 STALE / 80 AMBIGUOUS / 121 unanchored / 181 line-unchecked / 1718→1730 mentions**，并将 `hook-guidelines.md:109` 的 `_save_checkpoint` 定义行 pin 到当前3061、path-word tripwire 191。守卫自身仍然通过，更新仅是记录新增企业治理文档/测试/图标后的真实语料。
- **首轮保留的审计边界已关闭（详见第 7 节）**：访问层与知识层资源变更、关联会话变更及企业审计事件现已在同一个 `RuntimeState.transaction()` 中提交或回滚；仍保留的是既有的逐请求角色快照模型（角色/会话撤销在下一次请求验证时生效）。
- **提交与生产部署**：审计修复与并发完成的首次登录强制改密门禁/文档/截图提交为 `d73e1546`（31 文件，+1007/-170），已推送 `origin/main`。生产 API/UI 由 `/home/ubuntu/uc-deploy-20261227c` 构建并滚动发布：当前 `uc-api = localhost/uc-api-agents:20261227c`（`67bd9a412369`，旧 `20261227b` 保留为 `pre-20261227c`），`uc-ui = localhost/uc-dashboard:agents-20261227c`（`2b11f3128cfe`，旧 `20261227b` 保留为 `pre-20261227c`）；Gateway 保持 `audit-20261227`（本轮未改 Rust/协议）。随后并发 QA 补齐强制改密后的 `sessionKey` 依赖刷新修复（`dashboard/src/App.tsx`）并提交推送 `b7f8c738`；重新全量前端 **358 passed**、build/lint 通过后构建 `localhost/uc-dashboard:agents-20261227d`（`1cf6491db99b`）再次滚动 UI，当前生产 UI 为该 `20261227d`，公开入口哈希 `3VVTSdFq`，API 保持 `20261227c`。公开首页已切换新入口哈希 `BEMQfQIs`，`/dashboard/api/auth/status` 200，生产 API 日志无 Traceback/ERROR；公开 HTTPS E2E 再次确认登录返回 `ucs1`/`ugw1`（900s、无静态 secret）、capability/刷新调用成功、logout `revoked:2` 后会话未认证、刷新401、两个 capability 均 gRPC16，静态 bearer 与再次登录仍正常。测试结果：全量 Python 首轮 **5462 passed / 122 skipped / 11 failed**（全部为后述基线/误报，业务0失败）、相关宽回归 **243 passed / 4 skipped**、前端全量 **358 passed / 0 failed**、`npm run build`/`npm run lint`、Ruff、py39 与守卫均通过。

## 7. 第三轮：事务化审计与临时凭据生命周期（2026-12-27 夜）

- **审计一致性 HIGH/边界修复**：新增 `RuntimeState.transaction()` / `RuntimeTransaction`，允许在一个事务内执行多个带锁/版本/guard 的 `mutate`、`delete`、事务内可见自身写入的 `query`。`AuditLog.append_in(tx, …)` 将审计事件加入调用方事务；任何一条后续写入或审计插入失败，SQLite 回滚整个事务、PostgreSQL 事务不提交。重要实现细节：SQLite 事务期间同线程 helper 复用同一连接，禁止嵌套 `with conn` 在退出时提前提交；会话淘汰/清理使用 `RuntimeTransaction.query` 读取未提交的新会话，避免 PostgreSQL 独立连接看不到自身写入导致每用户 50 个会话上限失效。
- **迁移范围**：Access 的创建/编辑用户、密码重置、撤销全部会话、自助改密（更新凭据+撤销旧设备+签发/登记新会话+审计同一事务）、单设备撤销、目录退出登录、自定义角色创建/编辑/删除、目录登录（清理/限额淘汰/登记/更新 last_login/auth.login 审计同一事务）；应用层登录 handler 改为 `authenticate(..., audit_login=True)` 并移除提交后的独立 `auth.login` append，审计失败不会返回可用孤儿会话。Knowledge 的创建、编辑、提交评审、撤回、批准/拒绝、发布、归档、恢复、删除全部将条目变更与审计事件放入同一事务；删除仍在 guard 内重新检查生命周期。
- **回归**：`test_runtime_state.py` 覆盖多键提交、异常回滚、事务内读取/删除；`test_enterprise_knowledge.py` 注入 `knowledge.entry.created/updated` 审计异常，确认新草稿不存在、更新后标题/正文/版本均保持原值；`test_enterprise_access.py` 注入 `access.user.created`、`access.user.password_reset` 与 `auth.login` 审计异常，确认未创建 ghost 用户、重置失败后旧密码/旧 generation/旧设备会话仍有效、失败登录不遗留注册会话；成功登录仅生成一条登录审计并可验证新会话。宽回归 **83 passed / 1 skipped**，随后定向 **41 passed / 1 skipped**。
- **并发完成的临时凭据 TTL**：外部并行补丁新增 `UC_TEMPORARY_PASSWORD_TTL_SECONDS`（默认 72h，钳制 5 分钟–90 天，非法值回默认；`parse_temporary_password_ttl`），`create_user`/`reset_password` 生成临时密码时持久化 `temporary_password_expires_at`，普通密码为 `null`；登录、会话验证对已过期的强制改密凭据按无效处理，管理员重新签发可恢复；`/enterprise/me` 与登录响应暴露期限，前端强制改密表单显示本地化截止时间并把首次临时密码登录直接路由到企业治理页。旧版没有到期字段的 `must_change_password` 记录保留原强制改密行为，避免升级锁死。与我们的同事务改造合并后临时密码及审计/会话测试通过。
- **最终回归与守卫**：相关 Python 宽回归 **194 passed / 4 skipped**；新增 SQLite 事务内嵌套读回滚、事务内游标查询、Access/Knowledge 审计异常回滚及外部临时凭据到期用例全部通过。前端全量 **359 passed / 0 failed**，`npm run build`、`npm run lint`、Ruff、py39 通过。新增事务/审计文档产生 3 个可解析 mention，spec-ref census 更新为 **1718→1733 mentions**（其余 320 refs / 240 located / 217 OK / 23 stale / 80 ambiguous / 121 unanchored / 181 line-unchecked 不变），行尾基线仍为 **3252 tracked / 3173 text / 79 binary + 1 gitlink**；两份守卫 53 项复测通过。
- **提交与生产部署（第三轮）**：提交 `c44a7316`（24 文件，+1025/-347）已推送 `origin/main`，工作区干净。生产由 `/home/ubuntu/uc-deploy-20261227e` 构建并滚动替换 API/UI：当前 `uc-api = localhost/uc-api-agents:20261227e`（`ae78fe063a47`，旧 `20261227c` 保留为 `pre-20261227e`），`uc-ui = localhost/uc-dashboard:agents-20261227e`（`38e10ab7288f`，旧 `20261227d` 保留为 `pre-20261227e`），Gateway 保持 `audit-20261227`。公开首页 HTTP 200 并切换到新入口哈希 `CGUD1ELs`，认证状态 200，API 日志无 Traceback/ERROR；生产 HTTPS E2E 再次通过（目录 capability 900s/无静态 secret、capability 刷新与原/新调用 27 字节成功、logout `revoked:2` 后旧会话失效、刷新 401、两个 capability 均 gRPC16，静态 bearer 可用、二次登录会话/凭据不同且新 capability 正常）。本地预览 API 已重启到本轮代码（父进程 33024），Vite 5173、Valen 8088、Gateway 50051/50052 均在线。
