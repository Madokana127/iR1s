# M7-5c 旁路影子对照与零额外发送说明

本功能用于用户自行启动的长测期间，**只读旁路观察**候选 M7 决策，不改变主策略。默认关闭。
它不发送消息、不调用模型或外部工具、不写入持久记忆/主存储，也不消耗主策略的预算、随机数、
状态、统计或调度时序。开发与离线验证均不启动任何真实群聊或真实服务。

## 启停与一键回退

- 配置文件 `shadowComparison.enabled` 默认 `false`；显式设为 `true` 后重启才启用。
- 程序化运行时（`BotRuntime`）提供即时启停：`enableShadowComparison()`、
  `disableShadowComparison()`、`setShadowComparisonEnabled(false)`。
- 一键回退：保持/改回 `shadowComparison.enabled: false`，或运行中调用
  `disableShadowComparison()`；主策略不受影响，影子立即停止接收事件。
- 读取脱敏聚合：`runtime.getShadowComparisonReport()`；停止/关闭时也会在 info 日志输出一条
  `[shadow] aggregate {...}`（仅聚合数字，无群号、用户、正文、消息 ID）。既有长测脚本可通过该公开
  方法读取并按固定字段归一化报告；新增 `events.coalescedNonTriggerMessages`、
  `events.preSendReevaluations`、`events.preSendSkips` 不改变既有字段含义，默认关闭时仍为
  `disabled` 零值报告，现有 5d 汇总兼容，无需解析或透传原始日志。

## 观测口径

- 候选策略沿用主配置，但隔离启用 M7-1..M7-4 逻辑；每群独立 `SpeakGate`、独立虚拟时钟和固定种子
  隔离随机源；不传入适配器、LLM、工具、记忆、预算账本、主存储或主随机源。
- 惰性身份与别名：每次事件与门控评估时惰性读取 `adapter.selfUserId`、`selfDisplayName`、人格别名与
  配置别名，兼容 qqbot `READY` 后才赋值；结构化 `@`、引用机器人自身消息及显示名/人格别名均按当前
  身份解析。为匹配引用，影子仅在内存中有界记录已观察的自身消息与主策略确认发送消息 ID，不输出 ID，
  也不回灌候选假想发言。
- 零额外模型成本：候选人从不持有模型能力；语义判断候选一律标为 `undecided`
  （`semantic_judgment_required`），绝不冒充真实语义结论，也不计为沉默。
- 多消息合窗：合窗窗口按其 trigger 消息结算一次候选决策；同窗非触发消息不计入 `candidateDecisions`、
  不伪造多次应答，也不在停止时误报为 `shadow_stopped_before_decision`，而是计入
  `events.coalescedNonTriggerMessages`。停止/关闭时仍未到期的待决窗口按可确定的 trigger 记一次
  `undecided`（`shadow_stopped_before_decision` / `shadow_disabled_before_decision`），其余同窗非触发
  消息同样计入合并计数；撤回在决策前到达的消息记 `undecided`（`recalled_before_decision`）；重复消息
  ID 忽略并计入 `ignored`；异常计 `shadow_error` 并标 `undecided`；过载/状态上限/窗口推进上限分别
  计入 `overloadDropped`、`stateLimitDropped`、`flushLimitHits`。
- 分母与统计口径：`events.inboundMessages` 为通过自身/回填/撤回与重复检查后接纳的入站消息数；
  `candidateDecisions` 的 `reply`/`silence`/`undecided` 为已结算 trigger 的候选终局计数，`pending` 为
  尚未终局数，候选终局分母不含已合并的非触发消息；`coalescedNonTriggerMessages` 单列这些消息。
  `alignment.comparablePairs` 是双方同机会均有可执行终局（候选 `reply`/`silence` 与主策略
  `reply`/`silence`）的比对分母，`undecided` 配对单列不进入该分母；`candidateOnly`、
  `candidateUndecidedOnly`、`mainOnly`、`pendingWithoutMain`、`unmatched...` 分列。未标注流量仅输出
  同群同机会的聚合分歧、延迟、状态/计算增量与群覆盖，不计算正确率，不把门控意图当作送达。
- 发送前复判：session 的 `gate_decision` 中 reason 为 `pre_send_*`（如 `pre_send_already_answered`、
  `pre_send_still_valid`）的事件按事件单列计入 `events.preSendReevaluations`，其中 `action=skip`
  的计入 `events.preSendSkips`；无论是否携带消息 ID 均不覆盖原始门控意向、不重复配对，也不进入
  `mainDecisions`/`alignment` 或原门控分母，且不计作送达或取消数。
- `modelCalls` / `modelTokens` 恒为 0；`incrementalCost` 会计候选评估次数与窗口结算步数，
  `latency` 统计候选决策相对入站事件时间的延迟（基于事件时间戳，不使用主时钟推进）。
- 主路径边界：影子仅在内存中做受 `limits` 约束的同步观测（群、消息、机会、分钟入站与单事件窗口推进
  步数上限），不启动额外定时器，不发起网络/模型/工具/记忆/存储/预算调用；运行时影子入口、日志与
  停止钩子均异常隔离，错误计入 `errors` 并标 `shadow_error`，不阻塞主策略、不额外发言、不扣费、
  不写记忆或持久状态。

## 局限与不可覆盖项

- 影子不执行回复、不进入 responder/发送链路，也不把候选假想发言回灌为已发送状态，因此不评估
  回复文本质量，也不具备真实发送、工具调用、记忆写入或主策略副作用。
- 候选没有真实外发反馈：影子不调用 `recordBotMessageSent`，不更新主策略冷却、机器人发送频控、
  回复循环/延续状态或预算；候选概率采样使用的冷却与预算耗尽假设可能与主策略不同。候选 `reply`
  仅为门控意图，不等于进入 responder、实际发送计划或送达；这些偏差会使 `alignment` 分歧与延迟
  统计有偏，只能作门控层旁路对照，不能据此直接切换默认策略。
- 语义参与判断依赖模型，零模型影子无法判定，只能记为 `undecided`；不假装或模拟语义效果。
- 只观察门控层决策，不等价于主策略真实投递、限流、冷却后的完整回合结果；主策略合并窗口、
  忽略或过载丢弃的消息可能没有主策略终局日志，配对会保留为未配对/忽略计数。
- `alignment.bothReply` 等对齐数字只表示双方门控意向一致，不代表消息已规划或送达；长测实际送达
  须看主汇总的 `send.actualSentCount` 与发送失败/拦截分项。
- 影子聚合不能替代正式三群连续 4–6 小时长测，也不能据此自动切换默认策略；切换必须由用户确认。

## 离线验证

无需密钥或网络：

```bash
export PATH="$FNM_MULTISHELL_PATH/bin:$PATH"
npx vitest run test/shadow-comparison.test.ts test/qqbot-marathon.test.ts
```

离线回归覆盖：配置默认关闭与 YAML 显式启用、显式启停与一键退出、真实 `BotRuntime` 启动顺序与
READY 后惰性身份/结构化 @/引用/别名、主策略开关前后发送/模型请求/预算/内存存储/随机数/时钟记录
一致、影子零额外发送与零模型调用、多消息合窗分母与合并计数、重复 ID/撤回/跨群/容量与过载、
发送前复判单列且不污染原门控配对、未标注分歧对齐、未判定不计沉默、门控意图不代表送达、
异常/过载/状态上限不阻塞。
