# 测试套件本地 TCP 端口占用分析与测量指南

跟踪任务：`agentproject-b41.63`（关联取证：`agentproject-b41.62`）。

## 1. 背景与内核限制

本机（WSL2 mirrored networking）临时端口范围与回收窗口：

- `/proc/sys/net/ipv4/ip_local_port_range`：`44620..48715`（共 **4096** 个本地临时端口）。
- `/proc/sys/net/ipv4/tcp_fin_timeout`：**60 秒**（主动关闭方进入 `TIME_WAIT` 的保持时间）。

当一次全量 `npm test` 占用大量临时端口并留下数百上千条 `TIME_WAIT` 连接时，60 秒内连续运行几次全量测试就会把 4096 个端口槽位打满，进而影响本机其他本地服务（如网关/代理/其他测试进程）的回环连接。

## 2. 测量脚本：`scripts/measure-test-ports.ts`

独立于 `npm test` 之外的测量脚本，只在 Linux（`/proc/net/tcp` 与 `/proc/net/tcp6`）可用时采样，在 macOS / Windows 上会输出明确提示并安全退出（返回退出码 1，不会因读取 `/proc/net/tcp` 崩溃；`-h` / `--help` 在所有平台可用）。

### 用法

```bash
# 测量全量 npm test
npx tsx scripts/measure-test-ports.ts --json

# 测量单个测试文件（推荐在开发/回归阶段使用，避免频繁全量运行）
npx tsx scripts/measure-test-ports.ts --json -- npx vitest run test/qqbot-outbound.test.ts

# 调整采样间隔（默认 15ms）
npx tsx scripts/measure-test-ports.ts -i 10 -- npx vitest run test/qqbot-e2e.test.ts
```

### 指标说明

- `uniqueNewLocalPorts`：测试期间出现过的全部新增本地端口数（去重，包含 `LISTEN` 服务端端口与客户端临时端口，**最严口径**）。
- `uniqueNewListenPorts`：测试期间新创建的 `LISTEN`（`0A`）服务端端口数。
- `uniqueNewTimeWaitPorts` / `uniqueNewTimeWaitTuples`：进入 `TIME_WAIT`（`06`）的唯一本地端口数与唯一四元组数（会在 60s 内持续占用端口池）。
- `postTimeWaitTuples` / `peakTotalEphemeralSockets`：结束时的 `TIME_WAIT` 总数，以及测试期间回环/通配地址落在 `ip_local_port_range` 内的并发套接字峰值。

> 非 Linux 平台替代观测方式：macOS 可用 `lsof -iTCP -nP` 或 `netstat -an -p tcp`，Windows 可用 PowerShell `Get-NetTCPConnection -State TimeWait`。

## 3. 主要根因与优化结果（2026-12-09 实测）

### 根因定位

1. **`test/qqbot-outbound.test.ts` 长虚拟时钟与真实 TCP 超时竞态（占基线总量的 ~88%）**：
   - `uploads images` 用例在 `QqbotAdapter` 运行期间调用 `await clock.advanceBy(24 * 60 * 60 * 1_000)`。
   - `tokenManager` 收到默认的 `expires_in: 7200`（2 小时），会在 7150s 时唤醒后台刷新并调用真实 `fetch('/app/getAppAccessToken')`。
   - `ManualClock.advanceBy` 每次只刷新 32 个微任务 turn，真实回环 TCP `fetch()` 无法在微任务内完成，结果紧接着被 `ManualClock` 触发 `12_000ms` HTTP 超时中止、走退避重试，在 24 小时虚拟时间窗口里循环自旋约 **1887 次**，单这一条用例就占用了 **1893 个本地端口**（`516` 个 `TIME_WAIT` 端口）。
   - 修复：在该用例中为 `/app/getAppAccessToken` 注入微任务同步响应的 `fetchFn`，其余 `/gateway`、`/files`、`/messages` 仍走真实回环 HTTP；后台刷新在微任务内干净完成，不改变任何产品逻辑与测试断言。
2. **每条用例独立启停 `httpServer` / `WebSocketServer` 并销毁 keep-alive 连接**：
   - 各测试文件原先为每个用例（甚至同一用例内的多步）单独 `listen(0)` 建服并在结束后 `closeAllConnections()`，导致服务端端口与客户端 keep-alive 连接无法跨用例复用。
   - 优化：在 13 个起本地假服务器的测试文件内改用**单文件级惰性单例 / `beforeAll` + `afterAll` 共享服务**；每次用例开始或 `afterEach` 仅重置内存状态、替换请求处理器、关闭旧 WebSocket 客户端，**不在用例之间调用 `httpServer.closeAllConnections()`**，只在实际文件收尾 `afterAll` 时统一关闭。

### 全量实测对比（33 文件 / 547 用例）

测量命令：`npx tsx scripts/measure-test-ports.ts --json`（运行前基线 `TIME_WAIT = 0`）。

| 指标 | 优化前基线 | 优化后 | 降幅 |
|---|---:|---:|---:|
| 唯一新增本地端口 (`uniqueNewLocalPorts`) | **2140** | **175** | **-91.8%** |
| 唯一 LISTEN 端口 (`uniqueNewListenPorts`) | 218 | 28 | -87.2% |
| 唯一 TIME_WAIT 端口 (`uniqueNewTimeWaitPorts`) | 755 | 48 | -93.6% |
| 唯一新增 TCP 元组 (`uniqueNewTuples`) | 3407 | 484 | -85.8% |
| 结束时 TIME_WAIT 总数 (`postTimeWaitTuples`) | 992 | 314 | -68.3% |
| 峰值临时端口槽位占比 | 2750 / 4096 (67.1%) | 323 / 4096 (7.9%) | -88.3% |
| `npm test` 耗时 | 4.16s | 2.99s | -28.1% |

### 分文件测得唯一本地端口明细

| 测试文件 | 优化前 | 优化后 | 共享策略 |
|---|---:|---:|---|
| `test/qqbot-outbound.test.ts` | 1925 | 25 | 共享 1 HTTP+WS 服务 + `/app/getAppAccessToken` 微任务 `fetchFn` |
| `test/qqbot-e2e.test.ts` | 166 | 32 | 共享 1 假 QQBot(HTTP+WS) 服务 + 1 假 LLM HTTP 服务 |
| `test/llm.test.ts` | 39 | 8 | 共享 1 Mock HTTP 服务，同端口 `/steal` 验证禁止重定向 |
| `test/qqbot-probe.test.ts` | 34 | 9 | 共享 1 假 QQBot(HTTP+WS) 服务 |
| `test/stickers.test.ts` | 32 | 12 | 共享 1 假 HTTP 服务（合并图床与 QQ API 路由） |
| `test/doctor.test.ts` | 27 | 7 | 共享 1 假 HTTP 服务 + 共享 1 `startRefusedPort()` |
| `test/media.test.ts` | 25 | 16 | 共享 1 假 HTTP 服务（合并图床与 QQ API；仅跨端口重定向保留独立 `evilServer`） |
| `test/qqbot-connection.test.ts` | 20 | 9 | 共享 1 假 HTTP+WS 服务 |
| `test/qqbot-inbound.test.ts` | 17 | 6 | 共享 1 假 QQBot(HTTP+WS) 环境 |
| `test/capture.test.ts` | 14 | 5 | 共享 1 本地 `WebSocketServer` |
| `test/sticker-send.test.ts` | 14 | 7 | 共享 1 假 QQBot(HTTP+WS) 服务 |
| `test/vision.test.ts` | 13 | 6 | 共享 1 假 HTTP 服务（合并图床与 QQ API） |
| `test/core/responder.test.ts` | 9 | 3 | 共享 1 假 OpenAI HTTP 服务 |
| `test/runtime-e2e.test.ts` | 2 | 2 | 单服务已最小化 |
| `test/bot-dir.test.ts` | 2 | 2 | 单服务已最小化 |

## 4. Vitest 并行度与 HTTP Agent / 连接复用约定

### Vitest 并行度（`vitest.config.ts`）

- 当前保持默认配置（不限制为单线程）：在 16 核环境（`os.availableParallelism() === 16`）下按文件并行调度，全量约 3 秒完成；**单个测试文件内部始终在同一个 worker 进程内顺序执行**。
- 因此，把共享假服务器放到文件级 `beforeAll`/`afterAll`（或惰性单例）既不会引入跨文件竞争，又能让该 worker 内的全部用例共用同一个 `127.0.0.1:<port>`。
- 若后续测试规模扩大或主机端口池更紧，可按需在 CLI 传入 `--maxWorkers=4`（或 `--fileParallelism=false`）压低并发峰值，无需修改测试逻辑。

### HTTP Agent、Fetch 与 `refused-port` 规则

- **Node 26 默认 keep-alive**：Node 26 中 `http.globalAgent.keepAlive` 默认为 `true`，全局 `fetch`（undici）也自带连接池。只要同一测试文件内不更换 `127.0.0.1:<port>` 且不在 `afterEach` 调 `server.closeAllConnections()`，HTTP 请求即可自动复用 1–2 条 TCP 长连接。
- **新测试编写建议**：
  1. 优先复用文件内共享的本地假服务器（重置状态与 handler），只测试协议解析/重试/错误分类逻辑的单元用例优先注入 `fetchFn` 与 `webSocketFactory`，避免无谓开启真 socket。
  2. 测试里不得在 `QqbotAdapter` 运行期间对未注入微任务 `fetchFn` 的端点推进超过 token 刷新周期（7150s）的 `ManualClock.advanceBy`，否则会与 12s HTTP 超时竞态产生大量重连端口。
  3. 任何需要稳定返回 `ECONNREFUSED` 的用例必须使用 `test/helpers/refused-port.ts` 的 `startRefusedPort()`（不要 `listen(0)` 后立即 `close()`），且可在单文件内安全复用。
