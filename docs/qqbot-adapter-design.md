# M5-0 官方 QQ Bot 适配器设计文档（读与发）

状态：设计草案（已按 reviewer 审查意见完成首次修订），待复审与用户逐项确认实测后动工实现。跟踪任务：`agentproject-b41.41` / `agentproject-b41.42`。

## 来源标注约定

本文对官方 QQ Bot 协议、实测事件与仓库接口的每一条断言均标注出处：

- `[来源: 实测结构 / docs/qqbot-observed-shapes.md, 2026-12-06]`：编排者使用 `ir1s qqbot-probe` 在测试群完成首次只读抓取后整理的结构文档（不含任何真实内容与用户标识）。
- `[来源: 官方文档 <完整URL>, 读取日期 2026-12-06]`：经 `curl` 只读核对过正文的 `bot.q.qq.com` 真实文档页面（非 24780 字节缺省壳页面）。本次核对的真实页面清单见文末附录。
- `[来源: 仓库现有设计]`：本仓库已落地的接口与模块约定（`src/core/adapter.ts`、`src/core/events.ts`、`src/core/addressing.ts`、`src/core/send.ts`、`src/core/session.ts`、`src/capture/qqbot-probe.ts`、`docs/m1-conversation-core.md`、`docs/onebot11-adapter-design.md`）。
- `[待实测]`：官方文档未写明、页面回落为无正文缺省页或单人测试群尚未触发的项，必须在用户逐项同意后通过第 G 节验证清单确认。

---

## A. 与 `PlatformAdapter` 接口的逐项对应

适配器类建议位于 `src/adapters/qqbot/qqbot-adapter.ts`，实现 `src/core/adapter.ts` 的 `PlatformAdapter` 接口 `[来源: 仓库现有设计]`：

| 接口成员 | 设计映射 | 来源与说明 |
|---|---|---|
| `platform` | 固定为 `'qqbot'` | `[来源: src/core/events.ts]` |
| `selfUserId` / `selfDisplayName` | `start()` 连接网关并收到首帧 `t === 'READY'` 后，取 `d.user.id` 校验为非空字符串，并同步记录 `d.user.username` 为 `selfDisplayName`；**未拿到 `READY.user.id` 前 `start()` 不得返回完成**，若超时或断开未收到则按失败重连，绝不用空字符串进入会话 | `[来源: 实测结构 / docs/qqbot-observed-shapes.md §1, 2026-12-06]` + `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html, 读取日期 2026-12-06]` |
| `capabilities` | `canReadAllMessages`: 可配置，默认 `false`（官方默认仅推送 `@` 消息 `GROUP_AT_MESSAGE_CREATE`，需群主在群内开启“接收所有消息”才推送全量 `GROUP_MESSAGE_CREATE`；配置声明已开启时设为 `true`）<br>`canSendSticker`: `false`（官方未提供商城表情/贴纸发送接口；静态图经富媒体 `msg_type=7` 发送留待 M3 评估）<br>`canFetchHistory`: `false`（官方 OpenAPI v2 未提供群历史消息拉取接口）<br>`canPoke`: `false`（官方 OpenAPI v2 无群戳一戳接口）<br>`canReact`: `false`（群聊未提供群消息表情表态接口；频道表情表态仅适用于文字子频道）<br>`observableEvents`: `{ messageCreated: true, messageRecalled: false, messageUpdated: false, groupSendabilityChanged: true }` | `[来源: 实测结构 / docs/qqbot-observed-shapes.md §2/§4/§7, 2026-12-06]` + `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html & https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_del_robot.html & https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_add_robot.html, 读取日期 2026-12-06]` |
| `start()` | 通过 `resolveSecret` 解析 `appSecret`（仅限 env/file，严禁写死在配置）→ `POST /app/getAppAccessToken` 取令牌 → `GET /gateway` 取网关 WSS 地址并校验腾讯域名 → 连接 WS 完成 `Hello → Identify → READY` 拿 `selfUserId` → 启动令牌主动刷新与心跳循环 → 打印明确运行模式日志（只读或可发送） | `[来源: 仓库现有设计]` + `[来源: src/capture/qqbot-probe.ts]` |
| `stop()` | 置 `stopping = true` 拒绝新请求 → 在 `stopTimeoutMs` 内等待在途 HTTP 发送请求结算，超时仍未返回者按 `UnknownOutcomeError` 结算（**停机超时后不重试**）→ 中止令牌刷新、心跳与退避定时器 → 关闭 WS 连接 | `[来源: docs/m1-conversation-core.md §7.2]` + `[来源: src/capture/qqbot-probe.ts]` |
| `onEvent(handler)` | 订阅全量 `AdapterEvent`（`message.created`、`group.sendabilityChanged`），返回 `Unsubscribe`；`message.recalled` 与 `message.updated` 永不触发 | `[来源: src/core/adapter.ts]` + `[来源: 实测结构 / docs/qqbot-observed-shapes.md §4, 2026-12-06]` |
| `onMessage(handler)` | 兼容入口，转发 `message.created` 中的 `ChatMessage` | `[来源: src/core/adapter.ts]` |
| `sendGroupMessage(groupId, msg)` | 若 `allowSend !== true` 立即抛 `RejectedError({ reason: 'capability_unsupported', retryable: false })`；校验 `groupId` 在 `groups.allowlist` 内（或 `allowAllGroups` 已见有效群）；检查群是否处于 `muted`/`removed` 状态；在 `passive-only` 下严格绑定触发消息 `msg_id`（绝不跨消息借用）；**普通文本 (`msg_type=0`) 不输出原始 ID 或控制标签**（能原生引用对应目标时优先 `message_reference`，否则仅用可靠昵称降级、无可靠昵称则省略，兜底清理回显/畸形/裸 32 位十六进制/跨段拼接并禁 `@全体` 含新标签）；**仅带 `interaction: true` 且严格核验同群真实 `member_openid` 的定向互动**构造 `msg_type=2`（`markdown.content` 为 `<qqbot-at-user id="member_openid" /> 指令`，无顶层 `content`，禁自由 Markdown/标签/链接/普通文本降级重试；真实权限与客户端渲染 `[待实测]`）；经受限 HTTP 网关调用 `POST /v2/groups/{group_openid}/messages`（图片先走 `/files`），返回三态结果 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../trans/text-chain.html & .../type/markdown.html]` + `[来源: 仓库现有设计]` |
| `getSendPolicy(groupId)` | 返回该群当前的 `SendPolicy`（默认 `'passive-only'` 模式，严格按当轮触发消息绑定 `PassiveReplyToken`；仅在人工显式开启主动消息开关时返回 `'free'`，详见 C.4） | `[来源: src/core/adapter.ts]` + `[来源: src/core/send.ts]` |
| `getMemberInfo(groupId, userId)` | 官方成员查询接口仍处内邀阶段，适配器不发起任何额外 HTTP 查询；仅依据同群实时网关入站消息中带真实 `d.author.member_openid` 的活跃发言者（不用 `author.id` 或 `mentions[]` 兜底）维护带 TTL 与 LRU 上限的同群缓存返回成员信息（跨群隔离、重启/`stop()`/被移出群即清理，非成员或过期返回 `null`），绝不从历史文本或昵称猜测 | `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_members_member_openid.get.html, 读取日期 2026-12-06]` + `[来源: 仓库运行时实现]` |
| `fetchHistory` / `poke` / `react` | **不实现**（可选接口保持 `undefined`，由 `capabilities` 明确声明 `false`） | `[来源: src/core/adapter.ts]` |

---

## B. 入站映射表（`GROUP_MESSAGE_CREATE` / `GROUP_AT_MESSAGE_CREATE` → 统一事件模型）

当群主开启“接收所有消息”后，群内全部消息（含 `@` 机器人与普通消息）均以 `op: 0, t: "GROUP_MESSAGE_CREATE"` 推送，其结构与 `GROUP_AT_MESSAGE_CREATE` 一致 `[来源: 实测结构 / docs/qqbot-observed-shapes.md §2, 2026-12-06]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]`。适配器同时兼容处理 `GROUP_MESSAGE_CREATE` 与 `GROUP_AT_MESSAGE_CREATE`。

### B.1 顶层与消息体逐字段映射

| 官方字段 | 来源与形态 | 映射到统一模型 (`ChatMessage` / 内部状态) | 说明与注意点 |
|---|---|---|---|
| `op: 0`, `s`, `t` | 顶层帧字段 | 更新网关 `lastSeq = s`；`t` 路由事件类型 | `s` 从 `READY` 的 `1` 开始递增 `[来源: 实测结构 §1]` |
| `d.id` | string（形如 `ROBOT1.0_...`） | `ChatMessage.messageId = d.id`；**按 `(group_openid, d.id)` 去重后**再写入被动回复凭证池 | 同一 `msg_id` 可能被网关多次推送；重复推送**不得重置** `nextSeq` 与 `remainingUses`，也不得重复下发 `message.created` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html, 读取日期 2026-12-06]` |
| `d.group_openid` | string | `ChatMessage.groupId = d.group_openid` | 实测还见到 `d.group_id` 字段，但 OpenAPI v2 接口路径参数统一为 `group_openid` `[来源: 实测结构 §2]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]` |
| `d.timestamp` | string（ISO 8601，如 `2026-12-06T12:00:00+08:00`） | `ChatMessage.timestamp = Date.parse(d.timestamp)`（毫秒 Unix 时间戳）；解析失败时兜底 `clock.now()` | `[来源: 实测结构 §2]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]` |
| `d.author` | `{ id, member_openid, union_openid, username, member_nickname, member_role, avatar, bot }` | `sender.userId = d.author.member_openid ?? d.author.id`<br>`sender.nickname = d.author.username ?? ''`<br>`sender.card = d.author.member_nickname \|\| undefined` | `isSelf = (sender.userId === selfUserId \|\| d.author.id === selfUserId)`；`isHistoryBackfill = false`。若 `d.author.bot === true`（且非自身），可登记到已知机器人集合用于防互刷 `[来源: 实测结构 §2]` `[来源: src/core/addressing.ts]` |
| `d.content` | string（含普通文本、Unicode emoji、`<@id>`、`<faceType=...,faceId="...",ext="...">`） | 按顺序切分解析为 `TextSegment`、`AtSegment`、`FaceSegment`（详见 B.2） | 纯图片消息时 `content` 可能为 `""` `[来源: 实测结构 §3]` |
| `d.mentions[]` | `[{ bot, id, is_you, member_nickname, member_openid, member_role, scope, username }]` | 与 `content` 中 `<@id>` 对齐生成 `AtSegment`（详见 B.2） | **不得用昵称匹配是否点名，必须以 `mentions[].is_you === true` 为准** `[来源: 实测结构 §3/§7]` |
| `d.attachments[]` | `[{ content_type, width, height, size, url, filename, voice_wav_url?, asr_refer_text? }]` | 映射为 `ImageSegment` 或 `UnknownSegment`（详见 B.2 / B.4） | 图片 URL 为 `multimedia.nt.qq.com.cn` + `rkey`；收到即交 M3 立即下载 `[来源: 实测结构 §3]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]` |
| `d.message_scene.ext` | `string[]`（含 `msg_idx=...`、`ref_msg_idx=...`、`auth_token=...`） | 解析出 `msg_idx` 与 `ref_msg_idx` 维护双向索引表；**`auth_token=...` 视为敏感内部字段不得进入上下文或日志** | 详见 B.3 `[来源: 实测结构 §2]` |
| `d.message_type` | integer（实测 `0` 普通，`103` 出现在回复消息上；文档 `MsgElement` 另见 `3` 卡片、`101` 并行、`102` 聊天记录） | 仅作解析辅助与保留 `raw`，回复判定以 `message_scene.ext` 的 `ref_msg_idx` 为准 | `[来源: 实测结构 §2]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]` |
| `d.msg_elements[]` / `d.parallel_message.msg_nodes[]` | 引用或嵌套元素（含 `content`, `message_type`, `msg_idx`, `attachments`, `ark_data`） | 当 `ref_msg_idx` 命中映射表时补全 `replyToMessageId`；未命中（含 `TMP_...` 临时索引）或含嵌套媒体时提取被引用预览文本/附件补充上下文 | `[来源: 实测结构 §2/§3]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]` |
| `d.ark_data` | 结构化卡片对象（`ark_type`, `ark_name`, `prompt`, `fields`） | 转为可读摘要文本段或 `{ type: 'unknown', originalType: 'ark', raw: d.ark_data }` | `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]` |

### B.2 `content` 内嵌标签、表情与 `@` 的解析规则

1. **`<@id>` 与 `mentions[]` 对齐（确保 `detectAddressing` 命中 `selfUserId`）**：
   - 实测显示，`<@某个ID>` 里的 ID 与 `mentions[].id` 一致，`mentions[].is_you === true` 表示被 `@` 的是当前机器人 `[来源: 实测结构 §3]`。
   - **关键对齐**：`src/core/addressing.ts` 以 `segment.type === 'at' && segment.userId === selfUserId` 判定强点名信号；而 `selfUserId` 来自 `READY.user.id`，`mentions[].id` 在多人多群场景下是否恒等于 `READY.user.id` 尚未验证 `[待实测]`。因此：
     - 解析 `<@rawId>` 时，先在 `d.mentions` 中按 `m.id === rawId || m.member_openid === rawId` 查找对应条目；
     - 若 `mention?.is_you === true`，**强制将 `AtSegment.userId` 设为 `selfUserId`**（同时在 `raw` 中保留原始 `mention` 与 `rawId`），确保无论协议层 ID 是否同值，`detectAddressing` 都能稳定触发 `at_self`；
     - 若非本机器人，`AtSegment.userId` 取 `mention?.member_openid ?? mention?.id ?? rawId`，`AtSegment.name` 取 `mention?.member_nickname || mention?.username`；
     - 若 `<@all>` 出现（文档描述 `@全体成员` 替换为 `<@all>`，`mentions[].scope === 'all'`），映射为 `{ type: 'at', userId: 'all', raw }`（仅作入站表示，出站执行层禁止发 `@全体` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]` `[来源: docs/m1-conversation-core.md §7.7]`）。
   - 若出现 `mentions[]` 中 `is_you === true` 但 `content` 意外缺失对应 `<@...>` 标签的边界情况，补插一条 `{ type: 'at', userId: selfUserId }`，防止漏判点名。

2. **QQ 系统表情与表情包标签 `<faceType=...,faceId="...",ext="...">`**：
   - 实测形态：`content` 中出现 `<faceType=1,faceId="123",ext="eyJ0ZXh0IjoiLi4uIn0=">`，其中 `ext` 为 base64 编码的 JSON 字符串，解码后形如 `{"text":"表情名"}` `[来源: 实测结构 §3]`。
   - **区分逻辑**：
     - 解码 `ext`（失败时安全忽略不抛异常），读取 `parsed.text`：
     - 当 `parsed.text` 非空（或消息不带图片附件）时，映射为 `FaceSegment`：`{ type: 'face', faceId: String(faceId), name: parsed.text || undefined, raw }`；
     - 实测观察到**表情包（贴纸）**表现为：带有同样的 `<faceType,faceId,ext>` 标签但 `ext.text` 为空，**同时附带一个 `attachments[0]`（`image/jpeg` 静态图）** `[来源: 实测结构 §3]`。在此情形下，不把空的 `<faceType,...>` 渲染成无意义表情占位，而将同消息的静态图附件归一化为 `ImageSegment`（可在 `raw` 保留 `faceType/faceId` 线索，供 M3 判断是否入库表情库；**动图形态尚未观察到 `[待实测]`**）。
   - **Unicode emoji**：`content` 中的原生 Unicode 表情保留在 `TextSegment.text` 中，不做剥离 `[来源: 实测结构 §3]`。

### B.3 `message_scene.ext` 的 `msg_idx` ↔ `messageId` 映射表与引用处理

- 入站消息 `d.message_scene.ext` 中形如 `"msg_idx=REFIDX_xxx=="` 是本条消息的引用索引；若该消息是在回复他人，还会出现 `"ref_msg_idx=..."` `[来源: 实测结构 §2]`。
- **重要边界**：官方文档示例 3 显示 `ref_msg_idx` 也可能是 **`TMP_xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` 形式的临时索引** `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]`。这类 `TMP_` 值**不会**出现在任何消息的 `msg_idx` 中，查表必然未命中，必须直接走下述“未命中”降级路径。
- 机器人自己通过 `POST /v2/groups/{group_openid}/messages` 发出消息后，响应体 `ext_info.ref_idx` 同样返回该发出消息的 `REFIDX_...` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]`。
- **适配器内部维护有界双映射表（FIFO/LRU，例如单群保留最近 2000 条或进程内总上限 20000 条）**：
  - `idxToMessageId: Map<string, string>`：key 为 `${groupOpenId}:${msgIdx}` → value 为 `messageId`（`ROBOT1.0_...`）。
  - `messageIdToIdx: Map<string, string>`：key 为 `${groupOpenId}:${messageId}` → value 为 `msgIdx`（`REFIDX_...`）。
- **入站引用还原**：
  1. 提取 `ref_msg_idx` 后查询 `idxToMessageId.get(`${groupOpenId}:${refMsgIdx}`)`：
     - **命中**：设 `ChatMessage.replyToMessageId = targetMessageId`，并在 `segments` 头部插入 `{ type: 'reply', messageId: targetMessageId, raw }`。这样 `detectAddressing` 可从 `Store.getMessage` 准确查出原消息是否 `isSelf`，触发 `reply_to_self` 强信号 `[来源: src/core/addressing.ts]`。
     - **未命中**（包括 `TMP_...` 临时索引或引用了适配器启动前的历史消息）：**不**伪造一个不存在于 `Store` 的 `replyToMessageId`，而是从 `d.msg_elements[]` / `d.parallel_message.msg_nodes[]` 提取被引用内容的简洁文本预览，拼接在上下文前缀或 `{ type: 'unknown', originalType: 'external_reply', raw }` 中，确保模型仍看得到被回复内容 `[来源: 实测结构 §2/§3]`。
- **出站引用映射**：当 `OutgoingMessage.replyTo` 传入 `messageId` 时，查询 `messageIdToIdx.get(`${groupOpenId}:${outgoing.replyTo}`)`；命中则填入请求的 `message_reference: { message_id: refIdx }`，未命中则安全降级省略 `message_reference`（严禁把 `ROBOT1.0_...` 直接塞进 `message_reference.message_id`）`[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]`。

### B.4 `openid` 无 QQ 号的影响与图片下载边界

1. **只有 `openid` 没有 QQ 号的影响** `[来源: 实测结构 §2/§7]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html, 读取日期 2026-12-06]`：
   - 同一真实 QQ 用户/QQ 群在不同机器人 `AppID` 下分配的 `member_openid` / `group_openid` 互不相同，且无法反查真实 QQ 号。
   - 影响一（人设与提示词）：人设文件、欢迎语、工具提示词不能假设存在 QQ 号；展示层仅可用 `nickname`（`username`）/ `card`（`member_nickname`）与脱敏短 ID（`abbreviateUserId`）。
   - 影响二（配置与权限）：`groups.allowlist` 与 `admin.users`（`platform: 'qqbot'`）必须填写真实观测到的 `group_openid` 与 `member_openid`（不能填数字 QQ 号）。
   - 影响三（多 bot 与跨平台）：`iR1s` 的多 bot 隔离架构下每个 bot 独立目录和数据库天然适配不同 `openid`；但同一个群若同时接入 OneBot 11 与 QQBot，两条线路的用户 ID 无法直接等同。
2. **入站附件与图片下载边界** `[来源: 实测结构 §3/§6/§7]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html, 读取日期 2026-12-06]`：
   - 实测显示群图片 `url` 主机为 `multimedia.nt.qq.com.cn`，**直接 HTTP GET 下载无需鉴权头**，耗时约 0.2~0.3 秒，大小与 `size` 一致；但 URL 查询参数含 `rkey`，具有时效性（精确过期时间 `[待实测]`）。
   - 映射规则：
     - `content_type` 以 `image/` 开头 → `ImageSegment`（`url`, `filename`, `contentType`, `width`, `height`, `size`, `raw`）；
     - 语音（`content_type === 'voice'` 等，含 `voice_wav_url` / `asr_refer_text`）、视频（`video/mp4`）、文件（`file`）→ `{ type: 'unknown', originalType: contentType, raw: attachment }`（若含 `asr_refer_text` 可附带说明文本供后续阶段考虑，`[待实测]`）。
   - **M5 与 M3 职责边界**：适配器仅负责在入站阶段无损提取 `ImageSegment`（含 `url` / `contentType` / `size`）并立即触发下游（或注入可选的下载回调 / M3 媒体管线队列），**适配器自身不缓存大图二进制、不调用 VLM**；因链接含 `rkey` 会过期，适配器必须暴露 `resolveMediaSource(segment)` 或确保 `message.created` 在收到后**立即由 M3 媒体管线拉取落盘**（不可延迟到回复时再下载）。

---

## C. 出站映射、`SendPolicy`、`PassiveReplyToken` 与三态结果

### C.1 发送群消息接口与字段

- **接口**：`POST https://api.bot.qq.com/v2/groups/{group_openid}/messages` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]`
- **鉴权头**：`Authorization: QQBot {ACCESS_TOKEN}` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html, 读取日期 2026-12-06]`
- **接口频率限制**：100 QPS `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]`
- **关键请求体字段** `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]`：
  - `msg_type`: `0`（纯文本 `content`）、`2`（Markdown `markdown`）、`7`（富媒体 `media`）、`8`（图文卡片 `card`）。
  - `content`: 文本内容（仅 `msg_type=0`；`msg_type=2` 时使用 `markdown: { content }` 且**不传顶层 `content`** `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../server-inter/message/type/markdown.html]`）。**文本长度上限官方文档未写明精确数字（仅列错误码 `40054007` 消息长度超限）`[待实测]`**；适配器在实测前建议设置保守分段软上限（如 `behavior.maxReplyChars` 已有 160 字/条，硬截断安全阈值如 1500 字待实测校准）。
  - `msg_id`: 被动回复的消息 ID（来自入站事件 `d.id`，**60 分钟有效**；每条默认最多回复 **5 次**，机器人开发者为该群群主或管理员时最多 **50 次**）`[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html & https://bot.q.qq.com/wiki/develop/api-v2/changelog.html (20261117), 读取日期 2026-12-06]`。
  - `event_id`: 被动回复的事件 ID（来自事件最外层 `id`，与 `msg_id` 二选一，文档列明支持 `INTERACTION_CREATE`、`GROUP_ADD_ROBOT`、`GROUP_MSG_RECEIVE`）。其精确有效期与次数 `[待实测]`。
  - `msg_seq`: 整数（从 `1` 起），与 `msg_id` 联合使用以防重复发送；**相同的 `msg_id + msg_seq` 重复发送会失败（`err_code: 40054005`）**；同一 `msg_id` 下递增 `msg_seq` 可发送多条被动回复 `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html & https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html, 读取日期 2026-12-06]`。
  - `media`: `{ file_info }`（`msg_type=7` 时必填）。
  - `message_reference`: `{ message_id: refIdx }`（引用回复，仅当成功查到 `REFIDX_...` 时填写）。
- **响应体** `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]`：
  - `{ id, timestamp, ext_info?: { ref_idx } }`。将 `id` 作为 `SendMessageResult.messageId`，`Date.parse(timestamp)` 作为 `timestamp`，并将 `ext_info.ref_idx` 写入 `messageIdToIdx` 供后续引用机器人自身消息。

### C.2 发送图片的两步流程

1. **第一步：上传群富媒体** `POST /v2/groups/{group_openid}/files`（限频 50 QPS）`[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html, 读取日期 2026-12-06]`：
   - **始终设置 `srv_send_msg: false`**，仅换取 `file_info`（不让上传接口直接代发，以便统一经过 `msg_id`/`msg_seq`、引用与三态结算控制）；
   - `file_type: 1`（图片支持 png/jpg；官方软限制 20MB、硬限制 200MB；超过软限制会降级为文件类型上传，超过硬限制报错；**GIF 动图上传表现 `[待实测]`**）；
   - 上传方式选择：
     - **二进制直传（优先用于本地缓存图 ≤ 5MB）**：传 `file_type: 1`、`file_name`、`file_data`（官方文档要求二进制数据 `<= 5MB`，注意文档未明确 `file_data` 在 JSON 中是否 base64 编码，仅写“直接上传二进制数据”与示例字符串——**精确编码格式（base64 vs multipart）`[待实测]`**）；
     - **URL 上传（已有公网 HTTPS 资源）**：传 `file_type: 1`、`url`、`srv_send_msg: false`；
     - **分片上传合并（> 5MB）**：按 `upload_prepare` → 分片 PUT → `upload_part_finish` → `/files` 传 `upload_id`（注：本次 `curl` 访问 `v2_files_upload_prepare.post.html` 实为 24780 字节缺省页未取得请求体细节，分片接口字段记为 `[待实测]`）。
   - **响应字段** `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html, 读取日期 2026-12-06]`：
     - `file_uuid`、`file_info`、`ttl`（秒，`0` 表示可长期使用）；
     - `id`（string，发送消息唯一 ID，**仅 `srv_send_msg=true` 时返回**；因适配器固定传 `false`，仅作类型兼容）；
     - `raw_url`（string，COS 预签名 GET 下载链接，有效期与 `ttl` 一致，仅分片上传合并且 `file_type` 为图片/视频/语音时返回；**包含预签名凭据，严禁写入日志、`Store` 或摘要**）。
   - **缓存复用条件**：适配器可按 `(group_openid, sha256)` 缓存 `file_info`，复用判断必须处理 `ttl === 0` 长期有效的情形：
     `ttl === 0 || now < fetchedAt + Math.max(0, ttl - 15) * 1000`。
2. **第二步：发富媒体消息** `POST /v2/groups/{group_openid}/messages`：
   - 传 `msg_type: 7`、`media: { file_info }`，并附带 `msg_id`、`msg_seq`（若被动模式）与可选 `message_reference`。
   - **图文混排限制**：官方 `msg_type=0`（纯文本）与 `msg_type=7`（富媒体）互斥，同一条消息不能同时发文本和上传图片；若单次 `OutgoingMessage.segments` 同时出现文本与图片，在 `passive-only` 下需计入消耗 2 次被动回复额度或要求上层计划已按段拆分为纯文本段与纯图段。
   - **出站 `@` 与普通文本清洗**：
     - **普通群文本（`msg_type=0`）**：官方 `text-chain.html` 明确群聊 `@单个成员` **仅 Markdown 支持 `<qqbot-at-user id="member_openid" />`**，旧频道 `<@uid>` 写法在群纯文本会直接裸露。因此普通文本**严禁输出 `<@uid>`、`<qqbot-at-user>`、原始 `member_openid` 或裸 32 位十六进制**；遇到普通 `AtSegment` 时，若指向非本轮触发者的已知其他机器人（结构化 `isBot` / `mention.bot` / `knownBotIds`）且未显式设 `interaction: true`，则在剥离非法 `@` 等降级之前直接拒绝发送（不推断意愿、不自动升级、不按关键词猜测，不影响普通人聊天或对触发者本身的普通回应）；若允许普通提及且可对应目标消息 `ref_idx` 则优先转成原生 `message_reference`（不猜不错引），无法原生引用时仅在存在可靠昵称（排除等于 ID 等情况）时降级为纯文本 `@昵称`，否则省略并保留有用正文；同时兜底剥离 LLM 回显、畸形标记、跨段拼接、裸 32 位十六进制及与相邻十六进制连写的已知 32 位 `member_openid`（不误删无关 40 位哈希），并严格拦截一切 `@全体`（含 `<qqbot-at-everyone />` 与 `<qqbot-at-user id="all" />`）。
     - **定向互动（`msg_type=2`，`interaction: true`）**：仅当 `OutgoingMessage.interaction === true` 且目标通过同群实时网关真实 `author.member_openid` 核验（不用 `author.id` 兜底）时，才构造受控 Markdown 请求体 `{ msg_type: 2, markdown: { content: "<qqbot-at-user id=\"member_openid\" /> 指令正文" } }`（无顶层 `content`）。严禁将模型文本作为自由 Markdown、注入其他标签或链接；无法确认合法目标时直接失败不裸发，平台拒绝（如 `304036`/`40034127`）或网络重试均**绝不降级成普通文本**。**真实权限与客户端渲染/触发效果均尚未实测 `[待实测]`**。
- **Markdown 与 ARK 权限**：
  - **Markdown (`msg_type=2`)**：官方页面（2026/04/23 更新说明）写明群聊/单聊自定义 Markdown 已对所有机器人开放；其中图片需公网 URL 或预先通过素材管理获取 `qqbot-media://` 引用 `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/markdown.html]`。但对话场景下普通回复仍默认全走 `msg_type=0`（纯文本）与 `msg_type=7`（图片），**仅经过严格核验的定向互动 (`interaction: true`) 启用 `msg_type=2` 受控 `@` 提及**（真实线上权限与客户端渲染 `[待实测]`）。
  - **ARK (`ark`)**：官方页面明确说明需达到准入条件并向平台运营申请权限，无权限返回 `304004`；M5 不使用 ARK `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/ark.html & https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html, 读取日期 2026-12-06]`。

### C.4 映射到 `SendPolicy`、触发绑定凭证、单轮预算与 `msg_seq` 幂等

1. **策略模式 (`qqbot.sendMode`)**：
   - `'passive-only'`（**强烈建议作为开启 `allowSend: true` 后的默认模式**）：`getSendPolicy(groupId)` 返回 `{ mode: 'passive-only', passiveToken }`。
   - `'free'`（仅当用户在配置中明确确认测试群已打开主动发言开关时使用）：`getSendPolicy(groupId)` 返回 `{ mode: 'free' }`。在 `'free'` 模式下，若本轮触发消息恰好拥有未过期的被动 `msg_id` 且仍有次数，可优先用该 `msg_id` + `msg_seq`（待实测确认主被动额度隔离）；若耗尽/过期则省略 `msg_id` 发主动消息（**注意：当群处于 `muted` 状态时，即使 `free` 模式也严禁向该群主动试探发送**）。
2. **硬规则：凭证严格绑定本轮触发消息，绝不跨消息借用 `msg_id`**：
   - **入站去重后建池**：仅当 `(group_openid, d.id)` 首次入库（非重复推送）且非自身消息时，向 `PassiveTokenPool` 登记该消息凭证：
     `{ token: d.id, createdAt: receivedAt, expiresAt: Math.min(eventTs, receivedAt) + 59 * 60 * 1000, remainingUses: maxPassiveRepliesPerMsg, nextSeq: 1 }`（60 分钟官方窗口按 **59 分钟** 扣减时钟偏移缓冲 `[来源: 实测结构 §5]`）。重复收到的同一 `d.id` 帧**绝对不得重置 `nextSeq` 与 `remainingUses`**。
   - **严禁跨消息借用**：在 `passive-only` 模式下，一轮回复的每一段（包括重规划第二版）**必须且只能绑定本轮触发消息自己的 `msg_id`**（即通过 `SendPlanInput` / `OutgoingMessage.passiveToken = triggerMessage.messageId` 显式传入，或适配器仅查询该 `triggerMessageId` 对应的凭证条目）。**当本轮触发消息的 `remainingUses` 耗尽或超过 59 分钟时，直接以 `RejectedError('invalid_passive_token')` 结束，严禁从凭证池换用群里另一条无关消息的 `msg_id`！**（否则会把机器人后续回复挂到无关群友的消息上，造成语义错乱与误触发点名。）
3. **`passive-only` 下的单轮预算与重规划规则（`5` 次 vs `50` 次差异）**：
   - **次数上限差异**：官方文档注明每条 `msg_id` 默认最多回复 **5 次**，仅当**机器人开发者为该群群主或管理员时为 50 次** `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]`。由于测试群由用户自建，实测上限可能是 50，但生产中任意普通群是 5——**因此硬性规定：`maxPassiveRepliesPerMsg` 默认值必须保守设为 `5`，所有默认行为、单轮预算与测试用例绝对不得依赖 `50` 次**（仅允许用户确认自身为群主/管理员后通过配置调高至 `50`）。
   - **段数与重规划共用 `remainingUses`**：
     - 在 `passive-only` 模式下，单轮“首版多段发送 + 重规划第二版发送”共用该触发消息的 `remainingUses`（默认共 5 次）。建议配合 `behavior.maxReplyMessages <= 3`（留 2 次余量给可能的 1 次重规划），若模型单版计划超出当前 `remainingUses` 则在执行前按剩余次数截断（保留前 `remainingUses` 段）。
     - **重规划前预检**：在状态机尝试重规划前必须查询当前绑定 `msg_id` 的 `remainingUses` 与 `expiresAt`；若 `remainingUses < 1`（或接近过期如剩余 `< 5s`），**不得启动重规划**，直接保持已发部分并结束本轮。
     - **第二版计划接续同一 `msg_id` 与累计 `msg_seq`**：若同一触发消息的回复进入重规划，第二版计划**必须继续沿用同一个 `msg_id`**，并**接续累加同一个 `nextSeq`**（例如首版发出 2 段消耗 `msg_seq = 1, 2`，`remainingUses` 从 5 降为 3；重规划第二版最多只能再发 3 段，使用 `msg_seq = 3, 4, 5`）。只有在重规划是因为“打字/思考期间另一位成员新 `@` 了机器人”且状态机显式将触发消息切换为该新消息时，才允许改用新触发消息的 `msg_id` 并从其自身 `nextSeq` 起算。
4. **幂等与 `msg_seq` 复用（官方去重语义特例）**：
   - `OutgoingMessage.idempotencyKey`（每段由 `SendScheduler` 固定生成 `[来源: src/core/send.ts]`）首次在适配器分配 `(msgId, msgSeq)` 时即锁定绑定到 `idempotencyBindings`（同时令 `entry.nextSeq += 1`、`entry.remainingUses -= 1`）。
   - **硬规则：任何针对同一段消息的重试，必须复用同一对 `(msgId, msgSeq)`，绝不申请新 `msgSeq`！**
   - 与 OneBot 11 的本质区别：OneBot 11 协议端无发送去重键，故 `UnknownOutcomeError` 时严禁重试；而官方 QQ Bot 明确规定 **“相同的 `msg_id + msg_seq` 重复发送会失败（`40054005` 消息被去重）”** `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html & https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html, 读取日期 2026-12-06]`。因此携带 `msg_id + msg_seq` 遭遇 `UnknownOutcomeError`（超时 / `504` / 断线）时，**用同一对 `(msgId, msgSeq)` 重发 1 次是安全的**；若重发返回 `40054005`，反而证明首次请求已投递成功（详下表 C.5）。而未携带 `msg_id` 的纯主动消息无平台去重保护，发生 `UnknownOutcomeError` 时仍**绝对禁止重试**。

### C.5 发送结果三态与官方错误码映射

依据真实核对后的官方文档（`v2_groups_group_openid_messages.post.html`、`v2_groups_group_openid_files.post.html`、`api-call-guide.html`，读取日期 2026-12-06）：

| 响应 / 异常特征 | 适配器结算结果与动作 | `SendScheduler` / 上层行为 | 来源 |
|---|---|---|---|
| HTTP 200 且响应含 `id` | `{ status: 'confirmed', messageId: res.id, timestamp: parseTime(res.timestamp), raw }` | 将 `ext_info.ref_idx` 写入 `messageIdToIdx` 映射表 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html, 2026-12-06]` |
| HTTP 200 但缺失 `id`（且无 `err_code`） | 抛 `UnknownOutcomeError('missing_message_id')`（若含 `msg_id + msg_seq` 可按下方超时路径用同一对尝试确认/去重，否则不重试） | 禁止盲目发新 `msg_seq` | `[来源: 仓库现有设计]` |
| `err_code: 40054005`（消息被去重） | **区分场景**：<br>1) **由同一 `idempotencyKey` 的幂等重试触发**：证明首次已成功投递！结算为 `{ status: 'confirmed', messageId: 'dedup:' + msgId + ':' + msgSeq, raw }`（因 `40054005` 响应体不含原 `id` 与 `ref_idx` `[待实测]`，不写入 `messageIdToIdx` 并记告警日志）；<br>2) **首次正常递增发送却意外撞 `40054005`**：抛 `RejectedError({ reason: 'invalid_message', retryable: false })` | 绝不会产生群内重复消息 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../server-inter/message/overview.html, 2026-12-06]` |
| `err_code: 304023`（`PUSH_MSG_ASYNC_OK` 推送等待人工审核）或 `304024`（`REPLY_MSG_ASYNC_OK` 回复等待人工审核） | **不得映射成 `RejectedError('risk_control')`！** 一期不订阅需申请权限的 `MESSAGE_AUDIT`（`1 << 27`）时，视为**“已受理待审（pending_audit）”**，**既不是 `confirmed` 也不是 `rejected`**：适配器按 `UnknownOutcomeError('pending_manual_audit')` 返回给调度器并记告警日志（含 `trace_id`） | **不重试、不触发全局暂停、不假装已发入库**；待后续若获批订阅 `1 << 27`（`MESSAGE_AUDIT_PASS`/`REJECT`）后再补接异步回执 | `[来源: 官方文档 .../dev-prepare/api-call-guide.html & .../dev-prepare/interface-framework/event-emit.html, 2026-12-06]` |
| `err_code: 40034004`、`850026`、`850027`、`40093001`（富媒体转存/下载/超时/上传异常，官方建议“请重试”） | 抛 `RejectedError({ reason: 'other', retryable })`（同时清理对应 `file_info` 缓存）；**仅 `POST /files`（`srv_send_msg=false` 未发群消息）或携带 `msg_id + msg_seq` 的被动发送 `retryable=true`，主动 `POST /messages`（无去重键）`retryable=false`** | 若在 `POST /files` 或被动发送 `msg_type=7` 时触发，可由 `SendScheduler` 使用同一 `idempotencyKey`（同一 `msg_id + msg_seq`）最多重试 1 次 | `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html & https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html, 2026-12-06]` |
| `err_code: 50055001`（消息发送异常，请稍后重试）或 `50055006`（ARK消息发送异常，请稍后重试） | 抛 `RejectedError({ reason: 'other', retryable: binding.isPassive && !isStopping })`：**仅被动回复（带 `msg_id + msg_seq`）允许重试；主动消息无平台去重键，`retryable=false` 严禁重试** | 被动回复由 `SendScheduler` 在重试上限与退避内使用同一 `(msg_id, msg_seq)` 幂等重试（受 `40054005` 去重保护）；主动消息绝不重试 | `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]` |
| `err_code: 304080`（文件信息无效）或 `msg_type=7` 下其他 `4xx` | 清除对应 `uploadedCacheKey`；若该次 `file_info` 命中缓存且未重传过，允许同一次发送内重传一次 `/files` 后沿用同一 `(msg_id, msg_seq)` 重发（提前预留 2 个 QPS 槽位），否则抛 `RejectedError('invalid_message')` | 防止已失效的 `ttl=0` 缓存持续阻塞后续图片发送，且不额外消耗 `msg_seq`；**取舍：新鲜上传立即遇 `304080` 视为载荷/参数确定性错误，不再自动重传，避免白白消耗 `/files` 50 QPS 配额** | `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html, 读取日期 2026-12-06]` |
| HTTP `429`，或 `err_code` 为 `40034100`（主动消息超频控）、`1100100`（安全打击：消息被限频）、`304045`、`610012`/`610013`、`40093002`（文件日容量上限） | 抛 `RejectedError({ reason: 'rate_limited', retryable: false, retryAfterMs })` | 读取响应头 `Retry-After`（如有）；触发 `SendScheduler` 全局暂停 `pauseOnRateLimitMs` 并丢弃过期计划 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../v2_groups_group_openid_files.post.html & .../dev-prepare/api-call-guide.html, 2026-12-06]` |
| `err_code` 为 `40034006`（消息内容违规）、`304025`（`BEAT` 消息被打击）、`1100101`（内容涉敏）、`1100103`/`3300006`（安全打击） | 抛 `RejectedError({ reason: 'risk_control', retryable: false })` | 触发 `SendScheduler` 暂停并记告警；绝不重试违规文本（注：后续可按 I.4 评估是否为 `40034006` 单设不全局暂停的 `content_filtered` 细分） | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../dev-prepare/api-call-guide.html, 2026-12-06]` |
| `err_code` 为 `40054002`（机器人被禁言）、`850018`（群/机器人被禁言） | 抛 `RejectedError({ reason: 'muted', retryable: false })`，**并主动广播 `group.sendabilityChanged('muted')`** | 立即清空本群待发计划、暂停门控并禁止 `free` 模式试探发送 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../v2_groups_group_openid_files.post.html, 2026-12-06]` |
| `err_code` 为 `40034101`、`40054003`、`1100301`（非群成员）或 `1100104`（群已失效/不存在） | 抛 `RejectedError({ reason: 'removed', retryable: false })`，**并主动广播 `group.sendabilityChanged('removed')`** | 停止本群会话发送 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../dev-prepare/api-call-guide.html, 2026-12-06]` |
| `err_code` 为 `304103`、`304026`、`304027`、`304028`、`40034005`、`40034024`、`40034025`、`40034026`、`40034027`、`40034128`（`msg_id`/`event_id` 过期、无效、越权或次数超限） | 抛 `RejectedError({ reason: 'invalid_passive_token', retryable: false })`；将该 `token` 标记作废 | 不重试当前凭证 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../dev-prepare/api-call-guide.html, 2026-12-06]` |
| `err_code` 为 `40034105`（主动消息无权限）或 `304004`/`304036`/`304064`/`40034127`（ARK/Markdown/订阅无权限） | 抛 `RejectedError({ reason: 'capability_unsupported', retryable: false })`；`40034105` 时若配置了自动降级，本群临时切回 `passive-only`（带 TTL 过期清理） | 不重试主动发送 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html, 2026-12-06]` |
| HTTP `401`，或 `err_code` 为 `11241`/`11242`/`11243`/`11251`/`11261`/`11265`（令牌无效/过期或封禁） | 若为令牌过期且尚未刷新重试过：先刷新 `AccessToken` 后对**只读/上传或明确鉴权拦截（401/`11243`）**重试 1 次 `[待实测]`；仍失败或 `11265` 封禁抛 `RejectedError({ reason: 'unauthorized', retryable: false })` | `[来源: 官方文档 .../dev-prepare/api-call-guide.html, 2026-12-06]` |
| `err_code` 为 `10000`、`22006`、`304061`、`304080`、`305007`、`340069`、`40034008`~`40034011`、`40034029`、`40034106`、`40034108`、`40034109`、`40034124`、`40054007`（长度超限）、`40054010`（不允许 URL）、`850019`、`850031` | 抛 `RejectedError({ reason: 'invalid_message', retryable: false })` | 参数/格式错误，不可重试 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../v2_groups_group_openid_files.post.html, 2026-12-06]` |
| `err_code` 为 `40054016`（机器人已下线）、`304018`（未连上 gateway） | 抛 `RejectedError({ reason: 'other', retryable: false })` 并检查 WS 连接触发重连 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../dev-prepare/api-call-guide.html, 2026-12-06]` |
| **兜底**：其他未明确列出的非零 `err_code` 或 HTTP `4xx` / `500` | 抛 `RejectedError({ reason: 'other', retryable: false })` | **不可重试、不重试** | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../dev-prepare/api-call-guide.html, 2026-12-06]` |
| HTTP `504`、请求超时（默认 `12_000 ms` < `SendScheduler.ackTimeoutMs 15_000 ms`）、TCP 中断、`stop()` 中止 | **若携带了 `msg_id + msg_seq` 且非 `stop()` 中止**：允许用**同一对 `(msg_id, msg_seq)`** 幂等重发 1 次（遇 `40054005` 视为已投递）；否则或重发仍超时则抛 `UnknownOutcomeError('timeout_or_disconnect')` | 严禁切换 `msg_seq` 重试；无 `msg_id` 主动消息发生 `UnknownOutcomeError` 时绝不重试 | `[来源: 官方文档 .../v2_groups_group_openid_messages.post.html & .../server-inter/message/overview.html, 2026-12-06]` `[来源: docs/m1-conversation-core.md §7.2]` |

**设计取舍说明（序号回滚与远程图片 URL 白名单）**：
1. **`remainingUses` 与 `msg_seq` 回滚评估**：官方 `v2_groups_group_openid_messages.post.html`（读取日期 `2026-12-06`）仅明确“相同的 `msg_id + msg_seq` 会被去重（`40054005`）”，未说明 `40034006`（内容违规）、`40054007`（超长）等业务拒绝是否退还平台侧被动次数或清空去重表。因此，本机预处理/权限校验/本地媒体路径或魔数拦截/`POST /files`（`srv_send_msg=false`）及鉴权刷新失败均在 `allocateSeqForMessage` 之前或未消耗额外序号；而一旦 `POST /messages` 已发出且非 `304080` 缓存自愈，一律不回滚 `nextSeq` 与 `remainingUses`，避免后续消息撞 `40054005` 静默丢消息。
2. **待上传远程图片 `url` 校验**：`/files` 传 `url` 时由腾讯服务端抓取，非本机 SSRF，但仍可能诱导平台抓取非预期或内网地址；因此默认强制仅允许 `https:` 且拒绝回环/内网 IP、内嵌凭据、尾随点与 `xn--` 标签，并支持可选 `allowedRemoteImageDomains` 白名单按需收紧。
3. **待发送本地图片 `localPath` 校验**：默认 `allowedMediaRoots = []`（拒绝一切本地文件读取）；配置目录后先检验父目录 `realpath` 与 `lstat` 非符号链接，再以 `O_RDONLY | O_NOFOLLOW` 打开文件描述符（Windows 不强制内核 `O_NOFOLLOW`，降级为 `lstat + realpath + fstat` dev/ino 校验），在同一 fd 上执行 `fstat`（拒绝硬链接 `nlink > 1`、先校验大小上限再分块限量读取防大文件 OOM）并按魔数（PNG/JPEG/GIF/WebP/BMP）校验真实图片格式，不信任扩展名。

---

## D. 连接管理与 `qqbot-probe` 复用拆解

### D.1 网关地址获取与腾讯域名校验

- 必须先调用 `GET {apiBaseUrl}/gateway`（默认 `https://api.bot.qq.com/gateway`）获取 WSS 地址 `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/openapi/wss/url_get.html, 读取日期 2026-12-06]`。
- **实测重要差异**：`GET /gateway` 实测返回 `wss://api.sgroup.qq.com/websocket`，而非文档示例中的 `api.bot.qq.com` `[来源: 实测结构 / docs/qqbot-observed-shapes.md §1/§7, 2026-12-06]`。
- **域名校验策略**：
  - 生产环境强制 `protocol === 'wss:'`（HTTP 接口强制 `https:`），**禁止跟随 HTTP 重定向（`redirect: 'manual'`）**；
  - 网关主机名必须校验为腾讯官方域名后缀（`hostname === 'qq.com' || hostname.endsWith('.qq.com')`，覆盖 `api.bot.qq.com`、`api.sgroup.qq.com`、`sandbox.api.sgroup.qq.com`），拒绝任何非腾讯域名的下发地址；
  - 仅在测试注入的本地回环（`localhost` / `127.0.0.1` / `::1`）允许 `http:` / `ws:`。

### D.2 令牌刷新、Resume / Identify 与 WS 关闭码策略

- **令牌生命周期**：实测 `expires_in` 为 `3634`~`3944` 秒（文档写 7200 秒以内且示例为字符串 `"7200"`）；必须在接近到期前主动刷新 `[来源: 实测结构 §1]` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html, 读取日期 2026-12-06]`。
  - 沿用 `qqbot-probe.ts` 已验证策略：兼容 number 与数字字符串 `expires_in`，以 `refreshLeadMs = min(50_000, floor(expiresInMs / 2))` 调度后台定时刷新（落在文档所述的到期前 60 秒可换新令牌窗口内），同时检查 HTTP 200 响应体中的业务 `code`。
- **单连接分片**：一期固定单连接 `shard: [0, 1]`，默认订阅 `intents: 1 << 25`（`GROUP_AND_C2C_EVENT`）`[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html & https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/event-emit.html, 读取日期 2026-12-06]`。
- **断线重连（Resume vs Identify）**：
  - 正常断线或收到 `op 7`（Reconnect）：保留 `sessionId` 与最新 `lastSeq`，重连收到 `op 10 Hello` 后发送 `op 6 Resume`（`token: 'QQBot ...'`, `session_id`, `seq`），等待补发遗漏事件及 `t === 'RESUMED'` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html, 读取日期 2026-12-06]`。
  - 收到 `op 9`（Invalid Session）：清空 `sessionId` 与 `lastSeq`，强制刷新 `AccessToken`，重连后发送 `op 2 Identify`。
  - WS 错误关闭码（均见于 `websocket.html`, 读取日期 2026-12-06）：
    - `4008`（发送 payload 过快）、`4009`（连接过期）：允许重连后 `op 6 Resume`；
    - `4006`（无效 session id）、`4007`（seq 错误）、`4900~4913`（内部错误）：清空会话，重连后必须发 `op 2 Identify`；
    - `4001`/`4002`/`4010`/`4011`/`4012`/`4013`/`4014`（参数/分片/intent 无权限）及 `4914`（机器人已下架）/ `4915`（机器人已封禁）：不可恢复致命错误，不得无限重连，应记录告警并停止（`4914`/`4915` 时对跟踪群广播 `group.sendabilityChanged('muted')`）。
  - 退避策略：沿用指数退避（`initial=1000ms`, `max=30000ms`, `factor=2`, `jitter=0.2`），仅在收到 `READY`/`RESUMED`（且未遇 `op 9`）或连接稳定超过 `10000ms` 后重置失败计数。

### D.3 `src/capture/qqbot-probe.ts` 的代码复用与公共层抽取计划

未来实现 M5 时从 `src/capture/qqbot-probe.ts` 抽取公共模块到 `src/adapters/qqbot/`，同时**保持 `qqbot-probe` 自身的严格只读白名单锁不被削弱**：

1. **可抽取的公共基础模块**：
   - `QqbotAuthClient`（令牌缓存、提前刷新调度、HTTP 200 业务错误码检查、凭据脱敏注册）；
   - `QqbotDomainValidator`（API/WSS 腾讯域名校验 + `redirect: 'manual'` 保护）；
   - `QqbotGatewayClient`（WS 连接循环、`Hello`/`Identify`/`Resume`/`Heartbeat`/`op 7`/`op 9`/关闭码分类、指数退避重连，向上发射原始帧与解析后的 `Dispatch` 事件）。
2. **职责隔离边界**：
   - `QqbotProbeClient`（`src/capture/qqbot-probe.ts`）组合上述公共模块，但**保留自身的只读 HTTP 门闩（仅允许 `POST /app/getAppAccessToken` 与 `GET /gateway`）与只读 WS 门闩（仅允许 `op 1/2/6`）**，并直连 `JsonlCaptureWriter`；
   - `QqbotAdapter`（`src/adapters/qqbot/qqbot-adapter.ts`）同样组合 `QqbotAuthClient` + `QqbotGatewayClient`，并在受 `allowSend` 与 `groups.allowlist` 守护的出站客户端上额外开放 `/v2/groups/{group_openid}/messages` 与 `/v2/groups/{group_openid}/files`。

---

## E. 与会话状态机（`GroupSession` & `SendScheduler`）的衔接

1. **无撤回事件时的行为边界（`observableEvents.messageRecalled: false`）** `[来源: 实测结构 §4/§7]` `[来源: src/core/session.ts]`：
   - 官方 QQ Bot 在 `1<<25` 订阅下不推送任何群撤回事件。
   - 因此 `GroupSession.onMessageRecalled()` 永远不会被调用：被成员发错并迅速撤回的消息**不会**在 `Store` 生成撤回墓碑；已触发 `debouncing`/`thinking`/`typing` 或进入 `pendingMentions` 的消息**不会**因对方撤回而取消回复或触发重规划（已作为官方协议固有局限记录）。
2. **被动回复凭证流转与严禁跨借** `[来源: src/core/send.ts]`：
   - 入站去重后的首次 `GROUP_MESSAGE_CREATE` / `GROUP_AT_MESSAGE_CREATE` 先更新 `PassiveTokenPool`，再发出 `message.created` 给 `BotRuntime` → `Store` → `GroupSession`。
   - `GroupSession` 生成计划并交 `SendScheduler.submitPlan()` 时，**在 `passive-only` 下，每段计划必须携带本轮触发消息对应的 `passiveToken`（`triggerMessage.messageId`），适配器严禁在它耗尽或过期后自动换成别的群友消息 `msg_id`**；重规划前先核查该 `msg_id` 的 `remainingUses`，不足则放弃重规划并保留已发部分。
   - 若该 `msg_id` 已过期或次数归零，`SendScheduler` 在起跑前或段前检查直接以 `RejectedError('invalid_passive_token')` 拒绝，不会空等延迟或盲目调用接口。
3. **群消息通知开关事件 vs 真正的发送能力变更（`group.sendabilityChanged`）**：
   - **`GROUP_MSG_REJECT` 与 `GROUP_MSG_RECEIVE` 只更新入站推送状态，绝不触发 `group.sendabilityChanged`**：官方定义它们是“群管理员在机器人资料页操作关闭/开启**通知**” `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_msg_reject.html & https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_msg_receive.html, 读取日期 2026-12-06]`，事件体仅含 `timestamp`、`group_openid`、`op_member_openid`，只反映群内通知开关/入站事件推送状态（若收到 `GROUP_MSG_RECEIVE` 可可选登记其外层 `id` 作为 `event_id`），**不代表机器人被禁言或被移除**，不能改变 `GroupSession` 的发送能力状态。
   - **真正的发送能力受限只由以下来源触发**：
     - `GROUP_DEL_ROBOT` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_del_robot.html, 读取日期 2026-12-06]` → 广播 `group.sendabilityChanged({ status: 'removed', reason: 'group_del_robot' })`（会话立即清空待发计划并停发）；
     - `GROUP_ADD_ROBOT` `[来源: 官方文档 https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_add_robot.html, 读取日期 2026-12-06]` → 仅当携带有效非回退时间戳且严格新于该群已有保护时间戳时恢复 `removed`（同时间、更早、重复事件 ID 以及缺失/无效/超漂移回退的时间戳均忽略，且**保留 `platform muted`（含 `muted → removed → add`）与管理员静音 `admin_muted`**）后广播 `group.sendabilityChanged({ status: 'sendable', reason: 'group_add_robot' })`；
     - 发送/上传接口明确返回 `40054002` / `850018`（禁言）→ 广播 `group.sendabilityChanged('muted')`；返回 `40034101` / `40054003` / `1100301`（非群成员）→ 广播 `group.sendabilityChanged('removed')`。
   - **`muted` 状态下严禁主动探测发送**：一旦群进入 `muted` 状态，即使配置了 `sendMode === 'free'`，**也不得**主动发测试消息来探测是否已解禁，必须等待明确恢复事件、`unmute` 指令或人工确认恢复。
   - **跨重启残留 `removed` 的边界**：本项目不主动查询离线重入历史或群成员状态；停机期间错过的 `GROUP_ADD_ROBOT` 不会由普通入站消息、`@` 或 `GROUP_MSG_RECEIVE`/`GROUP_MSG_REJECT` 自动清除。仅在目标群管理员愿意且可重新邀请时，保持只读进程在线，由管理员移出并隔开数秒后重新邀请以触发时间严格更新的同群 `GROUP_ADD_ROBOT`，随后对比新消息前后的入站与 `platform_removed` 计数增量完成单群核对，严禁清库、批量重置、主动探测或放宽只读限制。

---

## F. 安全、配置与合规

1. **严格默认只读（沿用既有红线）**：
   - 配置字段 `qqbot.allowSend` 默认 **`false`**；
   - 双层代码防线：入口层（`sendGroupMessage` 未开启即抛 `RejectedError('capability_unsupported')`）+ 底层 HTTP 发送门闩（`allowSend !== true` 时仅允许 `POST /app/getAppAccessToken` 与 `GET /gateway`，任何发消息/上传路径代码上不可达）；
   - 开启发送同时要求目标 `group_openid` 在 `groups.allowlist` 中（空列表默认拒绝启动），或显式开启仅适用于 `qqbot` 的 `qqbot.allowAllGroups: true`（默认 `false`，与非空 `groups.allowlist` 互斥；由适配器维护网关已见有效群集合供 HTTP 与 outbound 校验，移除群即停止发送，不可向未见或伪造 `group_openid` 发送）。
2. **密钥管理与脱敏**：
   - `appSecret` 仅允许通过 `resolveSecret` 从 `secretEnv` 或 `secretFile` 读取（两者互斥，不接受 YAML 明文直接写死）；
   - `appSecret`、每次刷新的 `access_token`、`message_scene.ext` 中的 `auth_token=...` 以及 `POST /files` 返回的 `raw_url` 必须经过 `scrubSecrets` 或脱敏过滤，绝不进日志、报错、`Store` 或摘要。
   - 保持最小配置（仅含 `llm` 段）可加载：`qqbot` 配置段为可选且带保守默认值。
3. **AIGC 合规提醒**：
   - 据项目前期调研文档 `docs/qq-bot-plan.md` 第 2.1 / 3.8 节记录（**注：原调研文档标明该条来自未逐条复核的调研结论**），官方服务协议 4.2 要求 AIGC 机器人所接入的大模型须完成国内大模型备案并向用户告知，运营规范要求有违法内容过滤 `[来源: docs/qq-bot-plan.md §2.1/§3.8]`。
   - 本工具不在代码层替用户做备案校验，但必须在 `README`、`doctor` 提示与配置注释中明确提醒：**合规责任由部署与运营方自负，启用发送前须自行确认原始协议条款、大模型备案及内容过滤要求**。

---

## G. 发送能力的真实验证清单（实测计划）

> **强制执行前置原则（必须遵守）：以下所有会真实向测试群发送消息、上传文件或修改群内状态的步骤，均不得由脚本或 Agent 自动执行；每一步都必须由用户逐项明确同意后才执行，每次发送最小化测试文本/图片。**

| 编号 | 验证项 | 怎么测（用户逐项同意后执行） | 期望看到什么 | 风险与注意事项 |
|---|---|---|---|---|
| V1 | 被动回复 60 分钟窗口与 5/50 次上限 | 在测试群发一条触发消息记下 `msg_id`，分别在 1 分钟内连发第 1~6 条（以及开发者为群主时观察是否放宽到 50 次），和等待 > 60 分钟后再发 1 条 | 确认群主角色下实际次数上限是 5 还是 50；超次/超时后具体返回 `err_code`（`40034128` 还是 `40034005`/`304103`）与 `message` | 测试群内会刷出最多 5~6 条测试消息 |
| V2 | `msg_seq` 去重与 `40054005` 响应体 | 用同一 `msg_id` 故意重复发送相同 `msg_seq=1` 两次 | 确认第二次返回 `err_code: 40054005`，并记录其完整 JSON 字段（确认是否带原 `id`）及群内是否确实只有 1 条消息 | 仅多发 1 次请求，若未去重群内会出现重复文本 |
| V3 | 主动发言开关与未开启时的报错 | 先在未开启“允许主动发言”的群发一条不带 `msg_id` 的 `msg_type=0`；再由群主开启开关后发一条；另观察在 `free` 模式下携带 `msg_id` 回复是否占主动日额度 | 未开启时预期返回 `40034105`；开启后发送成功并记下 `id` 与 `ext_info.ref_idx` | 需群主操作群开关；开启后机器人具备主动发言能力 |
| V4 | 主动/被动触发限频表现 | 在用户同意的受控短脉冲下，观察接近 `20/qpm` 时返回的 HTTP 状态码、`err_code` 与是否带 `Retry-After` 头 | 确认是 HTTP `429` 还是 `40034100`/`1100100`，以及建议冷却时间 | 可能短时触发群/机器人限频冷却 |
| V5 | 纯文本长度上限与普通文本清洗 | 发送普通文本（不含 `<@uid>`）以及二分试探长文本（如 1000 / 2000 / 4096 字）直到触发 `40054007` | 确认纯文本不裸露 ID、单条群文本精确上限 | 长文本会产生较长刷屏，尽量控制试探次数 |
| V6 | 图片上传（直传、>5MB 分片与 20MB 软限）与动图 GIF | 1) 用 `POST /files` 分别测 `url` 与小图二进制直传（确认 `file_data` 是 base64 还是 multipart）；2) 测 1 张小 GIF；3) 测 1 个 > 5MB（验证 `upload_prepare` + `upload_part_finish` + `upload_id` 分片合并）及确认 > 20MB 软限制是否真的降级为文件类型 | 确认直传编码、`ttl`、GIF 是否保持动图、分片接口（缺省页未写明的字段）与 20MB 软限降级表现 | 会向群发送测试图，大文件上传耗费一定带宽与配额 |
| V7 | 群事件触发、`event_id` 与引用双向映射 | 1) 用已发出的 `ext_info.ref_idx` 发一条 `message_reference` 引用机器人自己；2) 观察群管理员关闭/开启通知（`GROUP_MSG_REJECT`/`GROUP_MSG_RECEIVE`）、移出/重新拉入（`GROUP_DEL_ROBOT`/`GROUP_ADD_ROBOT`）时 WS 推送什么；3) 实测使用 `GROUP_ADD_ROBOT`/`GROUP_MSG_RECEIVE` 顶层 `id` 作为 `event_id` 回复的有效期与次数上限 | 确认 `message_reference` 正常显示引用；确认这 4 类事件在全量模式下实际触发条件，以及 `event_id` 的过期时间与可回复次数 | 踢出/拉入会改变测试群机器人成员状态 |
| V8 | 内容审核（`304023`/`304024`/`40034006`）与 URL 限制 | 仅在用户同意下发 1 条含普通 `https` 链接（测试 `40054010`）；若触发 `304023`/`304024` 观察审核异步行为 | 确认是否禁止所有外链 URL（`40054010`）以及审核码具体表现 | **合规注意**：禁止使用违法违规文本测试内容审核，优先用普通 URL 测试 `40054010` |
| V9 | Markdown (`msg_type=2`) 权限与 `<qqbot-at-user>` 渲染实测 | 发送 1 条带 `<qqbot-at-user id="member_openid" />` 的受控 `msg_type=2`（`markdown.content`，无顶层 `content`）群消息 | 确认实际账户是否具备 `msg_type=2` 权限（无权限时记录 `304036`/`40034127`）及客户端是否渲染为真实 `@` 高亮与触发提醒（当前离线合成测试未实测） | 会向测试群发 1 条格式化 `@` 消息 |
| V10 | 多人场景、入站 `rkey` 时效与动图表情包 | 邀请另一位测试群友发言（含 `@` 机器人、普通表情、动图表情包、视频/语音）并用**只读探针**抓取，验证：1) `mentions[].id` 与 `READY.user.id` 是否一致；2) `member_role` 实际取值（`admin`/`member`）；3) 旧图片 `rkey` URL 隔 15/30/60/70 分钟能否 GET 下载 | 确认多人群成员字段真实格式、动图表情包形态与入站 `rkey` 精确过期分钟数 | 仅用只读探针 + 只读 GET，不发群消息，风险极低 |

---

## H. 离线测试计划（假 HTTP + 假 WebSocket，无网络、无真实密钥）

后续进入 M5 实现阶段时，严格使用本地 `http.createServer` + `ws.WebSocketServer` + `ManualClock` 编写离线测试，**禁止联网、禁止 sleep、禁止读取 `config.local.yaml` 或任何原始抓取文件**。测试夹具严格依据 `docs/qqbot-observed-shapes.md` 的结构手工构造（全部采用明显假值如 `FAKE_GROUP_OPENID_1`、`FAKE_USER_OPENID_1`），待官方匿名化工具落地后再补充匿名化真实夹具：

1. **鉴权与域名安全测试**：
   - 验证 `GET /gateway` 下发 `wss://api.sgroup.qq.com/websocket` 时放行，非 `.qq.com` 外部域名拒绝，`redirect: 'manual'` 拒绝 302 重定向；
   - 验证 `expires_in` 为数字或字符串时按窗口提前刷新，`appSecret` / `access_token` / `raw_url` / `auth_token` 不进日志、错误、落盘或测试夹具；
   - 验证 `op 7` / WS `4008`/`4009` 走 `Resume`，`op 9` / WS `4006`/`4007` 走刷新令牌 + `Identify`，WS `4014`/`4914`/`4915` 停止重连。
2. **默认只读硬锁测试**：
   - `qqbot.allowSend` 默认 `false` 时，调用 `sendGroupMessage` 抛出 `RejectedError('capability_unsupported')`，假 HTTP 服务器收到的请求严格只有 `POST /app/getAppAccessToken` 和 `GET /gateway`。
3. **入站归一化、重复推送去重与 `msg_idx` 映射测试**：
   - 回放基于 `qqbot-observed-shapes.md` 构造的夹具，验证 `<@id>` + `mentions[].is_you` 映射 `AtSegment.userId === selfUserId`（含 `mentions[].id !== selfUserId` 用例）、`<faceType,faceId,ext>` 解码、贴纸/图片映射；
   - 验证同一 `msg_id` 重复推送不会重置 `nextSeq` / `remainingUses` 也不会重复 emit；
   - 验证 `ref_msg_idx` 命中映射表时还原 `replyToMessageId`，而 `TMP_...` 临时索引或未命中时走 `msg_elements` 预览降级而不伪造 `Store` ID。
4. **被动回复绑定、单轮预算与 `msg_seq` 幂等测试**：
   - 验证 `passive-only` 下触发消息 A 耗尽 5 次后，**绝对不会借用群内消息 B 的 `msg_id`**，而是以 `invalid_passive_token` 拒绝；
   - 验证首版发送 + 重规划第二版共用同一 `msg_id` 与递增 `msg_seq`（且受 `remainingUses = 5` 上限拦截：剩余不足时不重规划或截断）；
   - 验证携带 `msg_id + msg_seq` 遇超时/`504` 时用**同一对 `(msg_id, msg_seq)`** 重发 1 次，收到 `40054005` 结算为已投递（不进 `messageIdToIdx`）；纯主动消息遇 `UnknownOutcomeError` 绝不重试；
   - 验证 `304023`/`304024` 结算为 `UnknownOutcomeError('pending_manual_audit')` 且不重试、不暂停；`40034004` 允许重试 1 次；未列出 `err_code` 映射 `other` 且不重试。
5. **通知开关与发送能力状态机隔离测试**：
   - 验证 `GROUP_MSG_REJECT` / `GROUP_MSG_RECEIVE` **不触发** `group.sendabilityChanged`；
   - 验证 `GROUP_DEL_ROBOT` / `40054002` / `40034101` 正确触发 `group.sendabilityChanged`，且 `muted` 状态下 `free` 模式严禁主动探测发送。

---

## I. 开放问题清单（动工前需实测或决策确认）

1. **文本长度上限与 URL 拦截边界**：`POST /v2/groups/{group_openid}/messages` 的单条 `content` 精确字符上限是多少？`40054010`（不允许发送 URL）是对所有 `http/https` 链接生效，还是仅限未报备域名？
2. **群聊 `POST /files` 二进制直传、分片与动图**：`file_data` 精确格式是 base64 字符串还是 `multipart/form-data`？大于 5MB 的 `upload_prepare`/`upload_part_finish` 真实接口字段（对应文档页回落缺省页）、20MB 软限制降级表现与 GIF 动图保留情况如何？
3. **Markdown (`msg_type=2`) 真实权限与 `<qqbot-at-user>` 客户端渲染效果**：官方 `text-chain.html` 指明群聊 `@单个成员` 仅 Markdown 支持 `<qqbot-at-user id="member_openid" />`（`msg_type=0` 旧 `<@uid>` 会裸露）；当前仅完成离线合成请求体与失败路径验证，真实账号权限（是否触发 `304036`/`40034127`）及客户端对 `<qqbot-at-user id="member_openid" />` 的高亮与被 `@` 方触发效果**均未实测**。
4. **内容审核错误码的暂停策略**：遇到 `40034006`（消息内容违规）或 `304025`（安全打击）时，是只拒绝本条消息防止误伤整账号全局暂停，还是按 `risk_control` 触发全局暂停？另 `40054005` 响应体是否完全不含原消息 `id`？
5. **被动/主动额度隔离与 `event_id` 细则**：开启主动发言后，携带 `msg_id` 回复是否完全不占每日 1000 条主动额度？`event_id`（来自 `GROUP_ADD_ROBOT` / `GROUP_MSG_RECEIVE`）的有效期与次数上限是多少？
6. **多人多群与补充媒体形态**：多人场景下 `mentions[].id` 与 `READY.user.id` 是否一致；`member_role` 的 `admin`/`member` 实际取值；动图表情包、语音、视频、群文件与 `C2C_MESSAGE_CREATE`（是否纳入 M5 首期还是先专注群聊）的真实字段。
7. **入站 `rkey` 图片精确有效期**：实测确认 `multimedia.nt.qq.com.cn` URL 的失效时间，以校准 M3 媒体下载告警阈值。
8. **官方格式匿名化工具**：在存入真实官方夹具前，需另建 `qqbot` 专用匿名化规则（对 `group_openid`、`member_openid`、`union_openid`、`auth_token=`、`msg_idx`/`ref_msg_idx`、`avatar`、图片 `rkey` 与聊天正文做稳定替换与泄露扫描）。

---

## 附录：本次只读核对过的官方文档真实页面清单（读取日期 2026-12-06）

以下页面均于 2026-12-06 经 `curl` 只读抓取核对，确认非 24780 字节缺省页：

- 获取访问凭证：`https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html`
- API 调用指南与公共错误码：`https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html`
- 获取通用 WSS 接入点：`https://bot.q.qq.com/wiki/develop/api-v2/openapi/wss/url_get.html`
- WebSocket 方式与关闭码：`https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html`
- 事件订阅与 Intents：`https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/event-emit.html`
- 全量群消息事件：`https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html`
- 群生命周期与通知开关事件：`https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_add_robot.html`、`https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_del_robot.html`、`https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_msg_reject.html`、`https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_msg_receive.html`
- 发送群聊消息：`https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html`
- 群聊富媒体上传：`https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html`
- 获取群成员信息（内邀中）：`https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_members_member_openid.get.html`
- 消息收发概述：`https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html`
- 消息文本链说明（群聊 `@` 仅 Markdown `<qqbot-at-user>`）：`https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/trans/text-chain.html`
- Markdown 消息：`https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/markdown.html`
- 结构化卡片消息（ARK）：`https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/ark.html`
- 变更记录：`https://bot.q.qq.com/wiki/develop/api-v2/changelog.html`
