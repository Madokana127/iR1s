# 官方 QQ Bot 事件的实测形态（2026-12-06）

来源：编排者用 `ir1s qqbot-probe`（严格只读）在用户的测试群里做的首次真实抓取，5 分钟、9 条群消息、18 帧。原始抓取含真实聊天内容和 openid，保存在仓库外的私有目录，**不得提交、不得贴出**；本文只记录结构、类型和枚举，不含任何内容和标识。

限制：测试群里只有一个真人（群主），所以多人场景（别人的消息、别人的角色）没有验证；只看到一个机器人、一个群。

## 1. 连接

- 取令牌：`POST https://api.bot.qq.com/app/getAppAccessToken`，实测 `expires_in` 为 3634 到 3944 秒（文档写的是 7200 以内），要在到期前提前刷新。
- 网关：`GET /gateway` 实测返回 `wss://api.sgroup.qq.com/websocket`，与文档示例里的 `api.bot.qq.com` 不同，**网关地址不能写死，也不能只信任 `api.bot.qq.com`**。
- 流程：op 10 Hello（心跳周期）→ 我们发 op 2 Identify（intents 为 `1<<25`，即 `GROUP_AND_C2C_EVENT`）→ 收到 `t=READY`（含 `session_id`、`shard`、`user{id,username,bot,status}`、`version`）→ 心跳 op 1 与 op 11 ACK。事件的序号 `s` 从 READY 的 1 开始递增。
- 关闭：正常关闭码 1000。没有遇到 op 7 与 op 9。

## 2. 事件：`GROUP_MESSAGE_CREATE`（全量模式）

“接收所有消息”开关打开后，群里每条消息都会推送这个事件，包括不 @ 机器人的消息和 @ 机器人的消息（**没有出现单独的 `GROUP_AT_MESSAGE_CREATE` 帧**）。

帧顶层键：`id`、`op`、`s`、`t`、`d`。

`d` 的键：`id`、`timestamp`、`group_id`、`group_openid`、`content`、`message_type`、`message_scene`、`author`、`attachments`、`mentions`、`msg_elements`、`parallel_message`（后几项只在对应情形出现）。

- `timestamp`：ISO 8601，带 `+08:00` 偏移。
- `author` 的键：`id`、`member_openid`、`union_openid`、`username`、`member_nickname`、`member_role`、`avatar`、`bot`。**只有 openid，没有 QQ 号**；`member_role` 见到的值是 `owner`（其余取值未观察）；`bot` 为布尔值。
- `message_type`：见到的值是 `0`（普通）和 `103`（出现在回复消息上，含义未经官方文档核实）。
- `message_scene`：`{ source: "default", ext: [ "auth_token=…", "msg_idx=…", "ref_msg_idx=…" ] }`。`msg_idx` 是本消息的序号，`ref_msg_idx` 是被回复消息的序号（回复时出现）。**序号与消息 ID 之间需要我们自己维护映射。**

## 3. 各类内容的形态

| 场景 | 形态 |
|---|---|
| 普通文字 | `content` 为文字，无附件 |
| @ 机器人 | `content` 里有 `<@某个ID>` 标记；`mentions[]` 的每项是 `{bot, id, is_you, member_nickname, member_openid, member_role, scope:"single", username}`；标记里的 ID 与 `mentions[].id` 一致；`is_you` 为真表示 @ 的是本机器人。判断“是否在叫我”应使用 `mentions[].is_you`，不要用昵称匹配 |
| 普通图片 | `content` 为空字符串；`attachments[0]` 为 `{content_type:"image/jpeg", width, height, size, url, filename}`；`url` 是 `https`，主机为 `multimedia.nt.qq.com.cn`，查询参数名有 `appid`、`fileid`、`rkey`、`spec`（带 `rkey` 说明链接有时效，**过期时间未测**） |
| 图片能否下载 | 可以，**不需要鉴权**，约 0.2 到 0.3 秒，字节数等于声明的 `size`，文件头是 JPEG |
| QQ 自带表情 | 无附件；`content` 里有标签 `<faceType=1,faceId="…",ext="…">`，`ext` 是 base64 的 JSON，解码后形如 `{"text":"表情名"}` |
| 收藏表情包（贴纸，静态与动图） | `<faceType=6,faceId="0",ext="…">` 标签，`ext` 里的 `text` 为空，**另外带一个图片附件**（2026-12-08 实测静态图与动图均为此形态） |
| 商城表情（静态与动态） | 只有 `<faceType=4,faceId="…",ext="…">` 标签，`ext` 里只有表情名字（`{"text":"…"}`），**没有图片附件或图片地址**（2026-12-08 实测） |
| 截图 | 无 `<faceType=…>` 标签，只有普通图片附件（2026-12-08 实测） |
| 回复 | `message_type` 为 `103`；`message_scene.ext` 含 `msg_idx` 与 `ref_msg_idx`；`msg_elements[]` 为 `{content, message_type, msg_idx}`，带有被引用消息的内容；`parallel_message.msg_nodes[]` 为 `{content, message_type}` |
| 文字里混有 emoji | `content` 里直接是 Unicode 表情字符 |

## 4. 没有收到的

- **撤回**：撤回一条消息，在 `1<<25` 订阅下**没有任何事件**。机器人无法得知消息被撤回。
- 机器人被拉进群、被移出群之类的事件：本次没有触发，未验证。
- 编辑消息：QQ 群聊本身不支持编辑，无需处理。

## 5. 延迟

接收时间与事件时间戳的差在 -0.6 到 -1.5 秒之间（负值来自本机时钟误差），可以认为是实时。

## 6. 还没验证的（不要当成已验证）

- 发送：被动回复窗口与次数、主动发言（需要群主开关）、限频、文本长度上限、发送图片。
- 多人聊天时他人的消息与角色（`admin`、`member` 等取值）。
- 图片链接过期时间；动图表情包的形态；视频、语音、文件消息的形态。
- 多个群、多个机器人同时在线时的行为。
- 单聊（C2C）消息的形态。

## 7. 对适配器设计的直接影响

1. 网关地址要从 `/gateway` 的返回值取，并按“腾讯自己的域名”做校验，不要写死主机。
2. 令牌按实际返回的 `expires_in` 提前刷新。
3. “是否被叫到”用 `mentions[].is_you`；用户标识用 `member_openid`，没有 QQ 号，所以人设里不能依赖 QQ 号。
4. 事件里没有撤回，会话状态机里依赖撤回的逻辑对官方 Bot 不会触发，要在适配器的能力声明里把“可观测撤回”标为否。
5. 引用关系要自己维护 `msg_idx` 到消息 ID 的映射。
6. 图片要在收到后尽快下载并缓存，不能等到之后再取。
7. 表情包：2026-12-08 补充实测确认收藏表情包的静态与动图均表现为 `faceType=6`（`ext.text` 为空）加单个图片附件；商城表情（动态与静态）为 `faceType=4` 且仅有名称无图片；系统表情为 `faceType=1`；截图无表情标签。

## 8. 补充实测（2026-12-08）

来源：在测试群中针对表情与图片类型的进一步只读抓包观察（不含任何内容与标识）：

- **收藏静态表情包**：`content` 含 `<faceType=6,faceId="0",ext="…">`（base64 解码后 `text` 为空），`attachments` 含 1 张静态图片。
- **收藏动图表情包**：同样为 `<faceType=6,faceId="0",ext="…">`（`text` 为空）加 1 个动图附件。
- **商城表情（静态与动态）**：只有 `<faceType=4,…>` 标签与 `ext.text` 名称，**不附带 `attachments` 或图片地址**。
- **QQ 系统自带表情**：`faceType=1`，无附件。
- **普通截图**：无 `<faceType=…>` 标签，仅携带普通图片附件。
