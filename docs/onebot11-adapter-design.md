# M2-3 OneBot 11 适配器设计文档（LLBot 正向 WebSocket 客户端）

状态：设计草案，待 reviewer 审查与真实样本核实后动工实现。跟踪任务：`agentproject-b41.39`。

## 来源标注约定

本文对 OneBot 11 协议与 LLBot 行为的每一条断言均标注出处：

- `[来源: OneBot 11 规范]`：OneBot 11 标准事件、消息段与动作接口规范。
- `[来源: LLBot 官方文档 / 调研]`：已核实的 LLBot 文档与项目前期调研结论（见 `docs/qq-bot-plan.md` 与 `bd memory llbot-windows-runbook`）。
- `[来源: LLBot 字段对照]`：仅对照 `/tmp/qq-repro/llbot-incoming.ts` 的输入消息字段名（未复制任何代码）。
- `[来源: 仓库现有设计]`：本仓库已落地的接口与约定（`src/core/adapter.ts`、`src/core/events.ts`、`src/core/send.ts`、`docs/m1-conversation-core.md`）。
- `[待样本核实]`：必须由用户抓回真实群聊样本并过 `ir1s capture-anon` 后，或真机小号联调时确认；实现前不靠猜测拍脑袋。

---

## 1. 与现有 `PlatformAdapter` 接口的逐项对应

适配器类建议位于 `src/adapters/onebot11/onebot11-adapter.ts`，实现 `src/core/adapter.ts` 的 `PlatformAdapter` 接口 `[来源: 仓库现有设计]`：

| 接口成员 | 设计映射 | 来源与说明 |
|---|---|---|
| `platform` | 固定为 `'onebot11'` | `[来源: src/core/events.ts]` |
| `selfUserId` | `start()` 建立连接后优先从首个 `meta_event`（`lifecycle`）取 `self_id`，若未立即收到或需要校验，则调用只读动作 `get_login_info` 取 `data.user_id`；两者均失败或超时时，`start()` 抛出明确错误并断开重连，**绝不用空字符串或猜测值进入会话**（防止 `isSelf` 与点名判定误伤自身消息） | `[来源: OneBot 11 规范 - get_login_info / 事件 self_id]` + `[来源: 仓库现有设计]` |
| `capabilities` | `canReadAllMessages: true`<br>`canSendSticker: true`（仅支持发送本地图/GIF 图片段；`mface` 商城表情不可直接发送）<br>`canFetchHistory: true`<br>`canPoke: true`<br>`canReact: true`<br>`observableEvents: { messageCreated: true, messageRecalled: true, messageUpdated: false, groupSendabilityChanged: true }` | `[来源: docs/qq-bot-plan.md §2.2/§3.5]` + `[来源: LLBot 官方文档]`（其中 `canPoke`/`canReact` 动作细节 `[待样本核实]`） |
| `start()` | 解析配置与令牌（`resolveOptionalSecret`）→ 打印明确运行模式日志（只读或可发送）→ 连接正向 WS → 确认 `selfUserId` → 检查消息格式 → 对白名单群执行一次受限历史补拉 → 开启事件广播与心跳监控 | `[来源: 仓库现有设计]` |
| `stop()` | 置 `stopping = true` 拒绝新请求 → 在 `stopTimeoutMs` 内等待在途发送结算，超时仍未返回者一律按 `UnknownOutcomeError` 结算（不重试）→ 关闭 WS、清理重连与心跳定时器 | `[来源: docs/m1-conversation-core.md §7.2]` |
| `onEvent(handler)` | 订阅全量 `AdapterEvent`（`message.created`、`message.recalled`、`group.sendabilityChanged`），返回 `Unsubscribe` | `[来源: src/core/adapter.ts]` |
| `onMessage(handler)` | 仅作为兼容入口转发 `message.created` 中的 `ChatMessage`，新代码统一使用 `onEvent` | `[来源: src/core/adapter.ts]` |
| `sendGroupMessage(groupId, msg)` | 若 `allowSend !== true` 直接抛 `RejectedError('capability_unsupported')`；否则校验群白名单与出站段，经 `echo` 并发请求表调用 `send_group_msg`，返回三态结果 | `[来源: OneBot 11 规范]` + `[来源: 仓库现有设计]` |
| `getSendPolicy(groupId)` | 返回 `{ mode: 'free' }`（个人号协议无官方被动回复令牌窗口限制，受账号级/群级风控限额约束） | `[来源: docs/qq-bot-plan.md §2.4]` |
| `fetchHistory(groupId, opts)` | 调用只读动作 `get_group_msg_history`，返回全部标记 `isHistoryBackfill: true` 的 `ChatMessage[]` | `[来源: LLBot 官方文档]` + `[来源: docs/m1-conversation-core.md §7.3]` |
| `getMemberInfo(groupId, userId)` | 调用只读动作 `get_group_member_info`（`no_cache: false`），映射为 `GroupMemberInfo \| null`；用户不在群或返回失败时返回 `null` 或按错误码处理 | `[来源: OneBot 11 规范 - get_group_member_info]`（返回字段细节 `[待样本核实]`） |
| `poke(groupId, userId)` | 若 `allowSend !== true` 抛 `RejectedError('capability_unsupported')`；否则调用群戳一戳动作 | `[来源: LLBot 官方文档]`（动作名 `group_poke` 或 `send_poke` 及参数 `[待样本核实]`） |
| `react(groupId, messageId, emojiId)` | 若 `allowSend !== true` 抛 `RejectedError('capability_unsupported')`；否则调用 `set_msg_emoji_like` | `[来源: docs/qq-bot-plan.md §3.4]`（参数名与 `emoji_id` 格式 `[待样本核实]`） |

---

## 2. 入站映射表（OneBot 11 / LLBot → 统一事件模型）

### 2.1 事件级映射

| OneBot 11 原始事件 (`post_type` / 子类型) | 映射到 `AdapterEvent` / 处理动作 | 关键字段与说明 | 来源 |
|---|---|---|---|
| `message`（`message_type === 'group'`） | `message.created` | `groupId = String(group_id)`、`messageId = String(message_id)`、`timestamp = time * 1000`、`sender = { userId: String(sender.user_id ?? user_id), nickname: sender.nickname ?? '', card: sender.card }`、`isSelf = String(user_id) === selfUserId`、`isHistoryBackfill = false` | `[来源: OneBot 11 规范]` |
| `message`（`message_type === 'private'`） | M2 阶段忽略（记 debug 日志） | 当前核心仅支持群聊，私聊管理员指令不在 M2 范围 | `[来源: 仓库现有设计]` |
| `message_sent`（`message_type === 'group'`） | 若开启 `reportSelfMessage`，映射为 `message.created`（强制 `isSelf: true`） | 入库幂等；`isSelf: true` 仅更新上下文，不触发 `SpeakGate` | `[来源: LLBot 运行手记 / bd memory llbot-windows-runbook]` + `[来源: docs/m1-conversation-core.md §7.3]` |
| `notice` / `group_recall` | `message.recalled` | `groupId = String(group_id)`、`messageId = String(message_id)`、`operatorId = String(operator_id)`、`timestamp = time * 1000` | `[来源: OneBot 11 规范]` |
| `notice` / `group_ban`（`String(user_id) === selfUserId`） | `group.sendabilityChanged` | `sub_type === 'ban'` → `status: 'muted'`，`mutedUntil = (time + duration) * 1000`；`sub_type === 'lift_ban'` → `status: 'sendable'` | `[来源: OneBot 11 规范]` |
| `notice` / `group_decrease`（`String(user_id) === selfUserId`） | `group.sendabilityChanged` | `sub_type === 'kick_me'` 或 `'leave'` → `status: 'removed'` | `[来源: OneBot 11 规范]` |
| `notice` / `group_increase`（`String(user_id) === selfUserId`） | `group.sendabilityChanged` | `status: 'sendable'`（机器人重新入群时恢复可发状态） | `[来源: OneBot 11 规范]` |
| `notice` / `notify`（`sub_type === 'poke'`） | 暂记结构化日志（不伪造为 `ChatMessage`） | 记录 `group_id`、`user_id`/`sender_id`、`target_id`、`raw_info`；若后续需要让模型感知被戳，可在 M3/M4 扩展入口 | `[来源: OneBot 11 规范]` + `[待样本核实 raw_info 结构]` |
| `notice` / `group_msg_emoji_like`、`group_upload`、`group_admin`、`essence` | 暂记结构化日志（不触发 `SpeakGate`） | 保留事件观测钩子，不干扰主对话状态机 | `[来源: LLBot 官方文档]` + `[待样本核实字段]` |
| `meta_event` / `lifecycle` | 更新内部连接与 `selfUserId` 状态 | `sub_type === 'connect' \| 'enable'` 提取 `self_id`；`sub_type === 'disable'` 视为协议端下线，对已跟踪群发 `group.sendabilityChanged('muted', 'protocol_disabled')` | `[来源: OneBot 11 规范]` + `[待样本核实 LLBot 生命周期触发时机]` |
| `meta_event` / `heartbeat` | 刷新心跳活跃时间戳；检测 `status.online` | 若 `status.online === false`（或 `status.good === false`），发出 `group.sendabilityChanged('muted', 'protocol_offline')`；恢复 `online === true` 后发出 `sendable` 并按需触发轻量补拉 | `[来源: OneBot 11 规范]` + `[待样本核实 LLBot heartbeat.status]` |

### 2.2 消息段映射（入站）

| OneBot 11 `type` | 统一 `Segment` | 字段映射与注意点 | 来源 |
|---|---|---|---|
| `text` | `TextSegment` | `text = data.text`，`raw = seg` | `[来源: OneBot 11 规范]` + `[来源: LLBot 字段对照]` |
| `at` | `AtSegment` | `userId = String(data.qq)`（`'all'` 原样保留），`name = data.name`，`raw = seg` | `[来源: OneBot 11 规范]` + `[来源: LLBot 字段对照]` |
| `image` | `ImageSegment` 或 `StickerSegment` | **关键差异**：LLBot 实际输出 `data.subType`，部分标准实现输出 `data.sub_type`；适配器统一读 `const subType = data.subType ?? data.sub_type`。当 `subType === 1 \|\| subType === '1' \|\| subType === 'sticker'` 时归一化为 `StickerSegment`（`sourceKind: 'image_sticker'`）；其余情况为 `ImageSegment`。同时解析 `file`、`url`、`summary`、`size: parseOptionalInt(data.file_size)` 并保留 `raw = seg` | `[来源: bd memory m2-llbot-real-fields]` + `[来源: LLBot 字段对照]`（`picSubType` 具体数值枚举 `[待样本核实]`） |
| `face` | `FaceSegment` | `faceId = String(data.id)`；`isLarge = Boolean(data.is_large) \|\| data.sub_type === 2`（LLBot 输出 `data.sub_type` 而非 `is_large`）；保留 `raw = seg` | `[来源: OneBot 11 规范]` + `[来源: bd memory m2-llbot-real-fields]` + `[来源: LLBot 字段对照]`（超级表情 `sub_type` 值 `[待样本核实]`） |
| `mface` | `StickerSegment` | `sourceKind: 'market_face'`、`emojiId: data.emoji_id`、`packageId: data.emoji_package_id !== undefined ? String(data.emoji_package_id) : undefined`、`key: data.key`、`summary: data.summary`、`url: data.url`、`raw = seg` | `[来源: LLBot 字段对照]`（字段在真实群聊中的取值 `[待样本核实]`） |
| `reply` | `ReplySegment` | `messageId = String(data.id)`，`raw = seg`；同时将消息中首个 `reply` 的 `messageId` 赋给 `ChatMessage.replyToMessageId` | `[来源: OneBot 11 规范]` + `[来源: LLBot 字段对照]` |
| `forward` | `ForwardSegment` | `forwardId = data.id !== undefined ? String(data.id) : undefined`；若存在内联 `data.content` 数组则递归转换为 `ForwardNode[]`；保留 `raw = seg` | `[来源: OneBot 11 规范]` + `[来源: LLBot 字段对照]`（`forward.content` 是否直接内联或需另调 `get_forward_msg` `[待样本核实]`） |
| `record` / `video` / `file` / `json` / `markdown` / `flashfile` / `shake` / `dice` / `rps` / `xml` / 未知段 | `UnknownSegment` | `{ type: 'unknown', originalType: seg.type, raw: seg }`，**无损保留原始 `raw`** 以便后续阶段或诊断使用 | `[来源: src/core/events.ts]` + `[来源: LLBot 字段对照]` |

### 2.3 `message` 数组格式 vs CQ 字符串格式

- **硬要求**：LLBot 配置必须设置 `messageFormat: "array"` `[来源: bd memory llbot-windows-runbook]`。
- 当适配器收到任何入站消息事件的 `message` 字段为 `string`（CQ 码字符串格式）而非数组时：
  - **禁止猜测或回退解析 CQ 码**（CQ 码转义与富媒体字段在字符串模式下易失真，且与结构化段假设冲突）；
  - 立即发出明确的错误日志（提示用户将 LLBot 的 `messageFormat` 修改为 `array`）并丢弃该畸形帧；若在启动握手/自检阶段就已检测到配置为字符串格式，直接拒绝启动或阻断处理。

---

## 3. 出站映射、三态结果与 `echo` 并发管理

### 3.1 `OutgoingMessage` → `send_group_msg`

出站动作 JSON 结构：`{ action: 'send_group_msg', params: { group_id: toOneBotGroupId(groupId), message: segments }, echo }` `[来源: OneBot 11 规范]`。

- **纯文本转义防注入**：所有用户/模型文本一律封装在 `{ type: 'text', data: { text } }` 对象段中通过 `messageFormat=array` 发送；在 OneBot 11 数组消息格式下，协议端按纯文本节点编码发送，不会把正文中的 `[CQ:at,...]` 当成控制段执行 `[来源: OneBot 11 规范]` + `[来源: docs/m1-conversation-core.md §7.7]`。
- **引用处理**：若 `outgoing.replyTo` 非空且 `segments` 首位尚无 `reply` 段，在数组头部插入 `{ type: 'reply', data: { id: outgoing.replyTo } }` `[来源: OneBot 11 规范]`。
- **各段出站映射**：
  - `text` → `{ type: 'text', data: { text: seg.text } }` `[来源: OneBot 11 规范]`
  - `at` → **执行层拦截 `userId === 'all'`**（禁止 `@全体` `[来源: docs/m1-conversation-core.md §7.7]`），其余映射为 `{ type: 'at', data: { qq: seg.userId } }` `[来源: OneBot 11 规范]`
  - `image` / `sticker`（仅 `localPath` / `url` / `file`，禁止直接重发 `market_face`）：优先使用 `localPath` 转 `file://` URI（`pathToFileURL(localPath).href`）或允许的 `file`/`url` 构造 `{ type: 'image', data: { file } }` `[来源: docs/qq-bot-plan.md §2.2/§3.5]`；若误传入无本地图的 `market_face`，抛 `RejectedError('invalid_message')` `[来源: 仓库现有设计]`。
  - `face` → `{ type: 'face', data: { id: seg.faceId } }` `[来源: OneBot 11 规范]`。

### 3.2 `echo` 关联、并发请求表与超时

- 每次发送分配唯一 UUID 字符串 `echo`（如 `crypto.randomUUID()`）`[来源: OneBot 11 规范 - echo 回显关联]`。
- 维护 `pendingActions: Map<string, PendingAction>`（记录 `action`、`createdAt`、`timer`、`resolve`、`reject`）。
- 请求超时 `actionTimeoutMs` 默认 **`12_000 ms`**（须小于 `SendScheduler` 的默认 `ackTimeoutMs = 15_000 ms`，使适配器能在调度器超时前明确结算）。
- 若 `stop()` 被调用、WebSocket 断开或 `actionTimeoutMs` 到期时请求仍未收到匹配 `echo` 的响应，从 `pendingActions` 移除并一律 reject 为 `UnknownOutcomeError`（**绝不重试** `[来源: docs/m1-conversation-core.md §7.2]`）。

### 3.3 发送结果三态与 `retcode` / `wording` 映射

| 适配器响应特征 | 映射结果 | 说明与后续动作 | 来源 |
|---|---|---|---|
| `status === 'ok'` 且 `retcode === 0` 且存在 `data.message_id` | `{ status: 'confirmed', messageId: String(data.message_id), timestamp, raw }` | 已确认送达 | `[来源: OneBot 11 规范]` |
| `status === 'ok'` 但缺失 `data.message_id` | 抛 `UnknownOutcomeError('missing_message_id')` | 无法确认消息 ID 时保守按未知结算 | `[来源: 仓库现有设计]` + `[待样本核实]` |
| `retcode` 为 `1403` / `401` / `403` 或 `message`/`wording` 含 `token`/`unauthorized`/`auth` | 抛 `RejectedError({ reason: 'unauthorized', retryable: false })` | 鉴权失败 | `[待样本核实 LLBot 实际错误码]` |
| `retcode === 100`、`102`、`10002` 或 `message`/`wording` 含 `invalid`/`empty`/`不支持`/`参数错误` | 抛 `RejectedError({ reason: 'invalid_message', retryable: false })` | 参数或消息格式错误（OneBot 11 常见错误码 `100`/`102`） | `[来源: OneBot 11 规范常见错误码]` + `[待样本核实 LLBot 实际值]` |
| `message`/`wording` 含 `禁言`、`muted`、`shutup`、`全员禁言` | 抛 `RejectedError({ reason: 'muted', retryable: false })`，并主动广播 `group.sendabilityChanged('muted')` | 立即触发群会话静音暂停 | `[来源: docs/m1-conversation-core.md §7.9/§7.10]` + `[待样本核实 LLBot 文案]` |
| `message`/`wording` 含 `不在群`、`not in group`、`群不存在`、`kicked`、`removed` | 抛 `RejectedError({ reason: 'removed', retryable: false })`，并主动广播 `group.sendabilityChanged('removed')` | 机器人已不在群内 | `[来源: docs/m1-conversation-core.md §7.9]` + `[待样本核实 LLBot 文案]` |
| `message`/`wording` 含 `风控`、`risk`、`安全提醒`、`spam`、`账号异常`、`冻结` | 抛 `RejectedError({ reason: 'risk_control', retryable: false })` | 触发 `SendScheduler` 全局暂停并通知管理员日志 | `[来源: src/core/send.ts]` + `[待样本核实 LLBot 文案]` |
| `message`/`wording` 含 `频繁`、`too fast`、`rate limit`、`发送过快` | 抛 `RejectedError({ reason: 'rate_limited', retryable: false })` | 触发 `SendScheduler` 全局暂停 `pauseOnRateLimitMs` | `[来源: src/core/send.ts]` + `[待样本核实 LLBot 文案]` |
| 其他明确 `status === 'failed'` 或非零 `retcode` | 抛 `RejectedError({ reason: 'other', retryable: false })` | 个人号防风控起见，非明确瞬态错误不盲目重发 | `[来源: 仓库现有设计]` + `[待样本核实]` |
| `actionTimeoutMs` 超时 / WS 断线 / `stop()` 中止 | 抛 `UnknownOutcomeError('timeout_or_disconnect')` | 结果未知，禁止重试 | `[来源: docs/m1-conversation-core.md §7.2]` |

---

## 4. 默认只读（硬要求）

1. **配置默认只读**：`onebot11.allowSend` 默认值为 **`false`**。
2. **双层代码防线**：
   - **入口拦截**：当 `allowSend !== true` 时，`sendGroupMessage()`、`poke()`、`react()` 立即抛出 `RejectedError({ reason: 'capability_unsupported', retryable: false })`；
   - **底层白名单门闩**：在唯一调用 `ws.send(...)` 的底层 `sendAction()` 方法内，强制校验动作名白名单。当 `allowSend !== true` 时，**仅允许只读动作白名单**（`['get_login_info', 'get_group_msg_history', 'get_group_member_info', 'get_image', 'get_file', 'get_status']`），任何写操作或发消息动作（`send_group_msg`、`send_*`、`set_*`、`group_poke`、`send_poke`、`delete_msg` 等）在代码构造上**永不进入 `ws.send`**。
3. **开启发送的三重门槛**：
   - `onebot11.allowSend === true`（人工显式开启）；
   - 目标群在 `groups.allowlist` 中（空列表时 `ir1s run` 拒绝启动 `[来源: src/cli/run.ts]`）；
   - 受 `SendScheduler` 账号级/群级与安全模式限额约束 `[来源: src/core/send.ts]`。
4. **启动日志明确宣告**：
   - 只读时打印：`[onebot11] 运行模式=严格只读 (allowSend=false)，已禁用所有发消息与写动作`
   - 可发送时打印：`[onebot11] 运行模式=可发送 (allowSend=true | safeMode=... | 账号上限=.../min | 群上限=.../min)`

---

## 5. 历史补拉（`get_group_msg_history`）

- **触发时机**：仅在 `start()` 握手并拿到 `selfUserId` 后，以及断线重连恢复后执行；**不作定时轮询** `[来源: docs/m1-conversation-core.md §7.3]`。
- **范围与上限**：仅对 `groups.allowlist` 内的群拉取；默认单次拉取 `historySyncLimit = 50` 条（可配置，硬上限 `100`）；`fetchHistory(groupId, { beforeMessageId, limit })` 传给 `get_group_msg_history` `[来源: LLBot 官方文档，具体分页参数名 message_seq / message_id 及返回序待样本核实]`。
- **去重与乱序**：
  - 将返回消息按 `time`（次关键字 `message_seq` / `message_id`）升序排序后依次入库；
  - 全部标记 `isHistoryBackfill: true`；
  - 依赖 `Store.insertMessage` 的 `(platform, groupId, messageId)` 唯一键去重，`BotRuntime` 遇到 `isHistoryBackfill === true` 时仅刷新上下文，**绝不触发 `SpeakGate`** `[来源: docs/m1-conversation-core.md §7.3]`。

---

## 6. 图片与媒体获取接口（衔接 M3）

- 入站 QQ 图片 `url`（含 `rkey`）约 57 分钟后失效 `[来源: docs/qq-bot-plan.md §2.2]`。
- **M2 职责边界**：OneBot 11 适配器只负责把入站段归一化为带 `url`、`file`、`subType`、`size`、`summary` 的 `ImageSegment` / `StickerSegment` 并保留 `raw`，**不在 M2 内部下载图片或调 VLM**；下载、哈希去重、本地缓存与视觉描述由 M3 媒体管线完成 `[来源: docs/qq-bot-plan.md §3.1/§3.5]`。
- **暴露的只读获取接口**：适配器提供 `resolveMediaSource(file: string): Promise<{ url?: string; localPath?: string; fileSize?: number; filename?: string } | null>`，内部调用只读动作 `get_image`（仅在 `file` 需要重新换取新 `rkey` URL 或本地路径时使用）`[来源: OneBot 11 规范 - get_image]`（LLBot `get_image` 返回字段细节 `[待样本核实]`）。

---

## 7. 连接管理、令牌与掉线恢复

- **正向 WS 与令牌来源**：
  - 本适配器作为客户端连接 LLBot 正向 WebSocket 服务 `[来源: bd memory llbot-windows-runbook]`。
  - 鉴权令牌通过 `src/config/secret.ts` 的 `resolveOptionalSecret` 加载，支持 `tokenEnv`（环境变量）与 `tokenFile`（文件），两者互斥；支持 `tokenMode: 'header' | 'query' | 'both'` 与 `tokenQueryParam`（默认 `'access_token'`）；所有日志与错误均用 `scrubSecrets` 脱敏 `[来源: 仓库现有设计]`。
- **重连退避**：
  - 复用 `WsCaptureClient` 已验证的重连退避策略：`initialReconnectDelayMs = 1000`、`maxReconnectDelayMs = 30_000`、`backoffFactor = 2`、`jitterRatio = 0.2`、`stableConnectionMs = 10_000`。
  - 仅在收到有效事件帧或稳定连接超过 `stableConnectionMs` 后才重置失败计数；连续多次在握手后立刻断开时仅打印一次鉴权/地址提示，避免重连风暴与日志刷屏 `[来源: 仓库现有设计]`。
- **心跳超时判定**：
  - 若 `heartbeatTimeoutMs > 0`（默认 `45_000 ms` `[LLBot 默认心跳间隔待样本核实]`），在最后一次收到心跳或入站帧后超时仍无动静时，视为死连接并主动断开重连。
- **LLBot 掉线与恢复**：
  - 当收到 `lifecycle(sub_type='disable')`、`heartbeat(status.online=false)` 或 WS 断线时，对白名单群广播 `group.sendabilityChanged({ status: 'muted', reason: 'protocol_offline' })`（清空待发计划并暂停发送调度，避免断线期间堆积过期消息）；
  - 重连成功且确认 `online !== false` 后，先执行一次受限历史补拉恢复漏收的群上下文，再对各群恢复 `group.sendabilityChanged({ status: 'sendable' })`。

---

## 8. 风控友好性与个人号安全模式默认值

- **职责切分**：断句与拟人打字延迟由 `src/core/humanize.ts` 处理 `[来源: 仓库现有设计]`；账号级与群级发消息频率由 `src/core/send.ts` 的 `SendScheduler` 处理 `[来源: docs/m1-conversation-core.md §7.10]`。
- **个人号安全模式默认建议**：
  - 为保持**只含 `llm` 段的最小配置可加载**（硬规则），`DEFAULT_SEND_CONFIG` 保持现有全局默认值不变；
  - 当在 `init-bot` 或 `onebot11` 配置启用个人号时，推荐并默认启用个人号安全配置（`onebot11.safeMode: true` 时在运行装配层覆盖或校对保守上限）：
    - `send.safeMode: true`
    - `send.accountPerMinute: 10`、`send.safeModeAccountPerMinute: 4`（跨全部群平均每分钟不超过 4 条）
    - `send.groupPerMinute: 3`
    - `send.pauseOnRateLimitMs: 120_000`（个人号遇风控/频控暂停 2 分钟）
    - `behavior.maxReplyMessages: 3`、`behavior.maxReplyChars: 160`（短句分段，避免刷屏）
- **遇到 `risk_control` 处理**：适配器抛 `RejectedError('risk_control', retryable: false)` 后，`SendScheduler` 立即全局暂停并丢弃过期计划，同时以 `error` 级别日志记录并通知运营者暂停排查，**绝不自动高频重试** `[来源: src/core/send.ts]`。

---

## 9. 测试计划（全部离线、注入假时钟/假服务）

待真实样本抓回并经 `ir1s capture-anon` 生成脱敏夹具后，与 M2 适配器实现一并落地以下测试（禁止 sleep、禁止联网、禁止使用未脱敏数据）：

1. **真实夹具回放测试**：使用本地 `ws.WebSocketServer` 重放 `test/fixtures/onebot11/` 下的匿名化真实夹具，断言生成的 `message.created`、`message.recalled`、`group.sendabilityChanged` 与全部段类型（含 `subType`/`sub_type` 贴纸、`face` 超级表情、`mface`、`forward`、`reply`）精确一致。
2. **默认只读硬锁测试**：`allowSend` 默认 `false` 时，调用 `sendGroupMessage`、`poke`、`react` 均抛 `RejectedError('capability_unsupported')`，且假 WS 服务器收到的出站动作帧中 **0 条**写动作（仅允许 `get_login_info` / `get_group_msg_history` 等只读白名单动作）。
3. **出站映射与三态测试**：
   - 验证文本包含 `[CQ:at,qq=all]` 仍按 `text` 段安全发送，且禁止发送 `AtSegment('all')`；
   - 假 WS 服务器验证 `echo` 并发乱序回包与 `confirmed`（取回真实 `message_id`）；
   - 验证各类 `retcode`/wording 映射到对应 `RejectedError.reason`（`muted`/`removed` 同步广播 `group.sendabilityChanged`；`rate_limited`/`risk_control` 触发全局暂停）；
   - 验证 `actionTimeoutMs` 超时与中途断线均结算为 `UnknownOutcomeError` 且不重试。
4. **CQ 字符串格式拒绝测试**：假服务器推送 `message` 为 string 的事件时，适配器拒绝猜解析并输出明确错误日志。
5. **连接、退避与历史补拉测试**：注入 `ManualClock` 测试握手即断指数退避、令牌从 `tokenFile` 读取且不进日志/错误、心跳超时重连、`online=false -> true` 状态切换、以及重连补拉 `isHistoryBackfill: true` 去重且不触发 `SpeakGate`。

---

## 10. `onebot11` 配置段草案与 Schema 接入

为保证只含 `llm` 段的最小配置依然能加载成功，在 `RawAppConfigSchema` 中新增可选的 `onebot11` 配置段（通过 `.default(...)` 注入保守默认值）：

```yaml
onebot11:
  enabled: false                    # 默认关闭；ir1s run -a onebot11 时要求为 true 或显式指定 wsUrl
  wsUrl: ws://127.0.0.1:3001        # LLBot 正向 WebSocket 地址（ws:// 或 wss://）
  # tokenEnv: LLBOT_TOKEN           # 与 tokenFile 互斥；经 resolveOptionalSecret 解析
  # tokenFile: ~/.config/ir1s/llbot.token
  tokenMode: header                 # header（默认）| query | both
  tokenQueryParam: access_token     # query 模式参数名
  messageFormat: array              # 仅支持 array（收到 string 时报错）
  allowSend: false                  # 硬要求：默认严格只读，必须显式设为 true 才允许发送
  safeMode: true                    # 个人号默认开启安全模式，降低账号级发送上限
  historySyncLimit: 50              # 启动/重连单群历史补拉条数上限（0 表示关闭）
  actionTimeoutMs: 12000            # 单次 WS 动作回包超时（须 < send.ackTimeoutMs）
  heartbeatTimeoutMs: 45000         # 心跳超时重连阈值（0 表示关闭）
  reportSelfMessage: false          # 是否开启了协议端自身消息回显
# 群白名单直接沿用顶层 groups.allowlist，不重复配置第二份白名单。
```

环境变量覆盖延续 `IR1S_ONEBOT11_*` 前缀（如 `IR1S_ONEBOT11_WS_URL`、`IR1S_ONEBOT11_TOKEN_FILE`、`IR1S_ONEBOT11_ALLOW_SEND`），并与 `src/config/redact.ts` 对接确保密钥脱敏。

---

## 11. 开放问题清单（需真实样本或真机小号联调核实）

在编写 `OneBot11Adapter` 代码之前，必须用用户抓取并匿名化后的真实样本逐一核实以下问题：

1. **`image` 贴纸区分字段**：真实样本中图片段到底使用 `data.subType` 还是 `data.sub_type`？表情包贴纸的值是否为数字 `1`（还是 `'1'` / 其他枚举值）？`summary` 在普通图与贴纸上的实际内容是什么？
2. **`face` 超级表情字段**：LLBot 真实输出中 `face` 是否使用 `data.sub_type` 而非 `data.is_large`？超级表情对应的 `sub_type` 数值是多少？
3. **`mface` 商城表情细节**：真实群聊转发或发送商城表情时，`mface.data` 中 `emoji_id`、`emoji_package_id`、`key`、`summary`、`url` 是否齐全？`url` 是否仍可不带 `rkey` 下载，以及 `mface` 图像本身是否需要 M3 转存后再作为图片发送？
4. **`forward` 转发消息形式**：真实群聊收到合并转发时，`forward.data.content` 是否直接内联，还是只给 `forward.data.id` 需要再调 `get_forward_msg` 展开？内联节点使用 `user_id`/`nickname` 还是 `uin`/`name`？
5. **戳一戳与表情回应事件及动作参数**：
   - 入站 `notify.poke` 的 `raw_info` 结构与发送者/目标字段（`user_id`、`sender_id`、`target_id`）；
   - 出站戳一戳实际动作名是 `group_poke` 还是 `send_poke`，参数键名为 `group_id + user_id` 还是 `target_id`？
   - `group_msg_emoji_like` 入站事件结构，以及出站 `set_msg_emoji_like` 的参数名（`message_id`、`emoji_id`、`set`？）。
6. **`get_group_msg_history` 分页与排序**：入参游标键名是 `message_seq` 还是 `message_id`？返回列表是时间升序还是倒序？是否包含机器人自身之前发的撤回/历史消息？
7. **`get_login_info` 与 `get_image` 实测响应**：`get_login_info` 与 `get_image` 返回的 `data` 字段精确格式，以及图片 `rkey` 过期后 `get_image` 能否成功刷新出可用 `url` 或本地路径？
8. **发送 `retcode` 与失败 `wording`**：LLBot 在发送成功、被禁言、被踢出群、触发频控、触发腾讯风控、鉴权失败（含 WS 建连拒连错误码与事件响应 `retcode`）时的真实 `retcode` 与 `message`/`wording`。
9. **心跳与掉线表现**：LLBot 默认 `heartbeat.interval` 是多少？QQ 掉线或被踢下线时，`heartbeat.status.online` 是否变为 `false`，还是直接触发 `lifecycle(disable)` 或断线？
