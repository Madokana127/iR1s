import { parseArgs } from 'node:util';
import { loadConfig, scrubSecrets } from '../src/config/index.js';
import {
  collectProviderSecrets,
  createLlmClientForSlot,
  type ChatSlotName,
} from '../src/llm/index.js';

function isChatSlot(value: string): value is ChatSlotName {
  return value === 'chat' || value === 'vision' || value === 'gate';
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      config: { type: 'string', short: 'c' },
      slot: { type: 'string', short: 's' },
      prompt: { type: 'string', short: 'p' },
    },
    strict: true,
  });

  const slotArg = values.slot ?? 'chat';
  if (!isChatSlot(slotArg)) {
    console.error(`无效的槽位: ${slotArg}（可选值: chat | vision | gate）`);
    return 1;
  }

  const prompt = values.prompt ?? '你好，请用一句话做个简短自我介绍。';

  const { config, configPath } = loadConfig({
    ...(values.config !== undefined ? { configPath: values.config } : {}),
  });

  const client = createLlmClientForSlot(config, slotArg);
  const providerConfig = config.llm.providers.find((item) => item.name === client.provider);
  const secrets =
    providerConfig !== undefined
      ? collectProviderSecrets(providerConfig.apiKey, providerConfig.headers)
      : [];

  console.log(
    `[smoke] 配置: ${configPath ?? '环境变量'} | 槽位: ${slotArg} | 提供方: ${client.provider} (${client.kind}) | 模型: ${client.model}`,
  );

  try {
    const response = await client.chat({
      messages: [{ role: 'user', content: prompt }],
    });

    console.log(`[smoke] stopReason: ${response.stopReason}`);
    console.log(`[smoke] 回复:\n${scrubSecrets(response.text, secrets)}`);
    if (response.toolCalls.length > 0) {
      console.log(
        `[smoke] toolCalls: ${scrubSecrets(JSON.stringify(response.toolCalls), secrets)}`,
      );
    }
    if (response.usage !== undefined) {
      console.log(
        `[smoke] usage: input=${response.usage.inputTokens}, output=${response.usage.outputTokens}, total=${response.usage.totalTokens ?? response.usage.inputTokens + response.usage.outputTokens}`,
      );
    } else {
      console.log('[smoke] usage: 服务端未返回 token 统计');
    }

    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[smoke] 请求失败: ${scrubSecrets(message, secrets)}`);
    return 1;
  }
}

const exitCode = await main();
if (exitCode !== 0) {
  process.exitCode = exitCode;
}
