# M7 离线合成基准（M7-5a）

本目录只包含离线合成数据：固定的多话题剧本 `replay-input.json` 与人工编写的期望标注
`labels.json`。所有昵称、群标识、用户标识和文本均为虚构合成内容，不来自真实群聊或真实账号。
本目录**不包含任何旧策略或新策略的预测结果**；测试中出现的预测都是计分器夹具，不代表真实策略表现。

## 文件职责

- `replay-input.json`：可回放输入。按场景给出合成事件流与 `decisionPoints`（仅声明在哪个锚点收集决策，
  不含任何期望动作或理由）。事件支持 `kind: "message"` 与 `kind: "recall"`，时间用相对场景起点的
  `atMs` 表示，配合顶层 `baseTimestampMs` 可还原绝对时间。`decisionPoints` 的 `target` 固定为
  `{ groupId, messageId, userId }`：锚定消息所在群、消息 ID 和该消息发送者。
  输入中的场景编号与决策点编号均为不透明编号（`sc-XX` / `dp-XX`），标题为中性说明，`categories`
  统一为 `["synthetic"]`，不编码期望动作、类别或场景语义；期望只保存在独立标注文件中。
- `labels.json`：人工标注。`annotationMethod: "manual"`，每个标注机会给出 `kind`、锚点 `target` 和
  手写 `rationale` 依据。`unlabeledOpportunities` 只列出不参与质量推断的机会。
- 策略预测：不在本目录预置，由下一阶段真实离线回放或测试夹具单独生成，每行一条 JSON（JSONL）。

## 预测格式

```json
{
  "opportunityId": "dp-00",
  "decision": "reply",
  "target": { "groupId": "grp-x", "messageId": "x-001", "userId": "u-a" }
}
```

- `decision` 只能是 `reply` 或 `silence`，表示该机会上的最终决策。
- 每条预测必须带锚点 `target`；`groupId`、`messageId`、`userId` 任一与标注锚点不同都记为
  `wrongTargetPredictions`，不能作为正确回复或连续对话成功。
- 同一 `opportunityId` 出现两条及以上合法预测记为重复机会，不择一猜测，直接排除出分母。
- 缺失预测、重复、结构非法、未知机会与未标注机会都会在聚合报告的 `integrity` 中单列；未标注机会的
  预测只统计行数与决策分布，绝不进入质量指标。

## 指标与分母（按机会计数，不按消息数）

只有带标注且恰有一条合法预测的机会进入分母；没有合法预测、重复、结构非法或同 ID 含非法行的机会
不进入分母，但保留在 `annotated` 与完整性计数中。

| 指标                                        | `annotated` 分母                   | 已评估 `denominator` | `numerator` 含义                            |
| ------------------------------------------- | ---------------------------------- | -------------------- | ------------------------------------------- |
| `missRate`（漏答率）                        | `reply` 与 `continuation` 标注机会 | 其中可评估机会       | 未正确回复（决策为 `silence` 或目标不匹配） |
| `falseInterjectionRate`（误插话率）         | `silence` 标注机会                 | 其中可评估机会       | 决策为 `reply`                              |
| `continuationSuccessRate`（连续对话成功率） | `continuation` 标注机会            | 其中可评估机会       | 决策为 `reply` 且目标匹配                   |

`continuation` 是应回复机会的子集，因此同时计入 `missRate` 与 `continuationSuccessRate` 的分母，
两处分母都显式报告。每个指标状态：

- `ok`：`denominator > 0`，`value` 为比例。
- `zero_samples`：该类无任何标注机会，`value: null`。
- `zero_denominator`：有标注但无任何可评估机会，`value: null`。空预测或全缺失不会得到 0% 的假绿。

`integrity.complete` 要求标注机会数大于 0、已评估机会等于标注机会、且没有非法预测行或未知机会预测；
`coverage` 为 `evaluatedOpportunities / labeledOpportunities`。`wrongTargetPredictions` 单独计数；
对于应回复机会，错目标同时使该机会无法算作正确回复，因此计入漏答或连续对话失败。

## 对照可比性与差值

`comparePolicies` 返回 `comparability` 与 `delta`：

- `comparability.status` 为 `comparable` 或 `not_comparable`；`reasons` 列出不可比较原因；
  `denominators` 展示三项指标在 baseline/candidate 两侧的 `annotated`、`evaluated` 与 `status`。
- 仅当两侧报告均 `complete`、三项指标两侧状态均为 `ok`、两侧分母一致且（若传入回放对齐摘要）
  对齐干净时，才输出 `delta = candidate - baseline`；任一方不完整、存在缺失/重复/非法预测、
  出现 `zero_samples` / `zero_denominator`、分母不一致或存在错目标/多发/未匹配等对齐异常时，
  `comparability.status` 为 `not_comparable` 且 `delta` 为 `null`。
- 不可比较时仍保留两侧各自的聚合指标、完整性计数与分母，但不输出跨分母差值，避免误导。

## 数据集覆盖

| 标注类别           | 覆盖标注数（类别可重叠） |
| ------------------ | ------------------------ |
| `interleaved`      | 3                        |
| `continuation`     | 1                        |
| `wrong_quote`      | 3                        |
| `already_answered` | 2                        |
| `retracted`        | 2                        |
| `cross_group`      | 2                        |
| `persona`          | 2                        |

合计 14 个标注机会（7 `reply`、6 `silence`、1 `continuation`）与 1 个未标注机会。
不透明输入编号与动作期望的连接仅通过 `labels.json` 中相同的 `dp-XX` / `sc-XX` 键完成。

## 复用接口

离线计分器位于 `test/m7-benchmark/scorer.ts`，输入校验器位于 `test/m7-benchmark/replay.ts`：

- `loadReplayInput(path)` / `parseReplayInput(raw)`：读取并校验可回放输入与决策点锚点。
- `loadLabelsFile(path)` / `parseLabels(raw)`：读取并校验人工标注。
- `loadPredictionRows(path)` / `parsePredictionJsonl(text)`：读取策略预测 JSONL。
- `scorePredictions({ labels, predictions, policy })`：返回只含聚合值的单策略报告。
- `comparePolicies({ labels, baseline, candidate })`：独立计分旧/新两份预测；仅当
  `comparability.status === "comparable"` 时给出 `delta`，否则 `delta: null` 并列出原因与两侧分母。

报告不包含机会 ID、消息文本、用户标识或逐样本明细，只输出聚合计数、分母、状态与比例。

## M7-5b 离线回放

命令（离线、确定性、无网络）：

```bash
export PATH="$FNM_MULTISHELL_PATH/bin:$PATH"
npx tsx test/m7-benchmark/offline-replay-cli.ts
```

回放位于 `test/m7-benchmark/offline-replay.ts`：旧策略保持 M7 开关默认关闭，候选开启
M7-1..M7-4 默认配置；两侧共用输入、固定时钟、固定种子随机源与确定性假模型（responder 默认
引用真实触发消息，semantic judge 默认 silent，pre-send 默认 still_valid）。实际发言只经隔离
假适配器收集，并按真实 turn 触发目标与实际引用目标核对：

- 旧版默认合并窗口：根据真实 `debounce` 入窗日志与 `Window flush` / 语义终局日志追踪成员；
  仅当窗口已真实结算且触发 turn 有健康终局（非错误、非超时、非未知）时，将被合并且未被实际
  回复的成员计作可解释的窗口沉默（`windowSilences`）。没有终局证据、模型错误或超时一律保留为
  缺失/未知，不因“没有发送”一概推断沉默。
- 实际发言按真实目标归属：若 B 触发的 turn 实际引用被 skip 的 A，则识别对 A 的发言（A 的
  误插话照常计入），B 只留下错目标记录且不能得分。错目标、多发与未匹配发言分别计入
  `wrongTargetSends`、`multiSendOpportunities`、`unmatchedSends`；任一异常或缺失都会使
  `alignmentClean` 为 `false`，回放 CLI 将对齐摘要传入对照，`comparability` 变为
  `not_comparable` 且不输出差值。
