import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  APP_SLUG,
  createAppConfigWithDefaults,
  type LlmProviderConfig,
} from '../src/config/index.js';
import {
  AnthropicClient,
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  LlmError,
  OpenAiCompatibleClient,
  createLlmClientForSlot,
  createSlotClients,
  resolveSlotProtocolMode,
  type LlmToolDefinition,
} from '../src/llm/index.js';

interface RecordedHttpRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  bodyText: string;
  bodyJson: unknown;
}

interface MockServerHandle {
  baseUrl: string;
  requests: RecordedHttpRequest[];
  close: () => Promise<void>;
}

const activeServers: MockServerHandle[] = [];

type MockServerHandler = (
  req: RecordedHttpRequest,
  res: ServerResponse,
  attemptIndex: number,
) => void | Promise<void>;

let sharedServerPromise: Promise<{
  setHandler: (handler: MockServerHandler) => MockServerHandle;
  clear: () => void;
  shutdown: () => Promise<void>;
}> | null = null;

async function createSharedMockServer() {
  const requests: RecordedHttpRequest[] = [];
  let currentHandler: MockServerHandler = (_req, res) => {
    res.writeHead(404);
    res.end();
  };
  const server = createServer((rawReq, res) => {
    const chunks: Buffer[] = [];
    rawReq.on('data', (chunk: Buffer) => chunks.push(chunk));
    rawReq.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let bodyJson: unknown = undefined;
      if (bodyText.length > 0) {
        try {
          bodyJson = JSON.parse(bodyText);
        } catch {
          bodyJson = undefined;
        }
      }
      const recorded: RecordedHttpRequest = {
        method: rawReq.method,
        url: rawReq.url,
        headers: rawReq.headers,
        bodyText,
        bodyJson,
      };
      requests.push(recorded);
      void Promise.resolve(currentHandler(recorded, res, requests.length));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const clear = (): void => {
    requests.length = 0;
    currentHandler = (_req, res) => {
      res.writeHead(404);
      res.end();
    };
  };

  return {
    setHandler: (handler: MockServerHandler): MockServerHandle => {
      requests.length = 0;
      currentHandler = handler;
      const handle: MockServerHandle = {
        baseUrl,
        requests,
        close: () => {
          clear();
          return Promise.resolve();
        },
      };
      activeServers.push(handle);
      return handle;
    },
    clear,
    shutdown: async () => {
      clear();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

async function startMockServer(handler: MockServerHandler): Promise<MockServerHandle> {
  if (sharedServerPromise === null) {
    sharedServerPromise = createSharedMockServer();
  }
  const shared = await sharedServerPromise;
  return shared.setHandler(handler);
}

async function withIsolatedMockServer(
  handler: MockServerHandler,
  run: (server: MockServerHandle, controller: AbortController) => Promise<void>,
): Promise<void> {
  const instance = await createSharedMockServer();
  const server = instance.setHandler(handler);
  const controller = new AbortController();
  try {
    await run(server, controller);
  } finally {
    controller.abort();
    await instance.shutdown();
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const handle = activeServers.pop();
    if (handle !== undefined) {
      await handle.close();
    }
  }
});

afterAll(async () => {
  if (sharedServerPromise !== null) {
    const shared = await sharedServerPromise;
    sharedServerPromise = null;
    await shared.shutdown();
  }
});

function makeProvider(overrides: Partial<LlmProviderConfig>): LlmProviderConfig {
  return {
    name: 'mock-provider',
    kind: 'openai',
    baseUrl: 'http://127.0.0.1:0',
    apiKey: 'sk-test-secret-key-9999',
    apiKeySource: 'config',
    ...overrides,
  };
}

describe('OpenAiCompatibleClient', () => {
  it('sends only explicitly provided parameters, handles images, and completes tool call round-trip', async () => {
    const server = await startMockServer((req, res, attempt) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (attempt === 1) {
        res.end(
          JSON.stringify({
            id: 'chatcmpl-1',
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  reasoning_content: 'let me call weather tool first',
                  tool_calls: [
                    {
                      id: 'call_weather_1',
                      type: 'function',
                      function: {
                        name: 'get_weather',
                        arguments: '{"city":"Beijing"}',
                      },
                    },
                  ],
                },
              },
            ],
            // Deliberately omit usage to verify tolerance for non-standard gateways
          }),
        );
        return;
      }

      res.end(
        JSON.stringify({
          id: 'chatcmpl-2',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '北京今天晴朗，气温 22°C。',
              },
            },
          ],
          usage: {
            prompt_tokens: 42,
            completion_tokens: 15,
            total_tokens: 57,
          },
        }),
      );
    });

    const client = new OpenAiCompatibleClient(
      makeProvider({
        name: 'oa-mock',
        kind: 'openai',
        baseUrl: `${server.baseUrl}/v1`,
        headers: { 'X-Gateway-Tag': 'local-test' },
      }),
      'gpt-4o-mini',
    );

    const tools: LlmToolDefinition[] = [
      {
        name: 'get_weather',
        description: 'Query city weather',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ];

    const turn1 = await client.chat({
      system: 'You are helpful.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看看这两张图并查天气' },
            { type: 'image', url: 'https://example.com/pic.jpg', detail: 'high' },
            { type: 'image', base64: 'AQID', mediaType: 'image/png' },
          ],
        },
      ],
      tools,
    });

    const req1 = server.requests[0];
    expect(req1?.method).toBe('POST');
    expect(req1?.url).toBe('/v1/chat/completions');
    expect(req1?.headers['authorization']).toBe('Bearer sk-test-secret-key-9999');
    expect(req1?.headers['x-gateway-tag']).toBe('local-test');

    const body1 = req1?.bodyJson as Record<string, unknown>;
    expect(body1).not.toHaveProperty('temperature');
    expect(body1).not.toHaveProperty('top_p');
    expect(body1).not.toHaveProperty('max_tokens');
    expect(body1).not.toHaveProperty('stream');
    expect(body1['messages']).toEqual([
      { role: 'system', content: 'You are helpful.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '看看这两张图并查天气' },
          { type: 'image_url', image_url: { url: 'https://example.com/pic.jpg', detail: 'high' } },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        ],
      },
    ]);

    expect(turn1.text).toBe('');
    expect(turn1.stopReason).toBe('tool_use');
    expect(turn1.usage).toBeUndefined();
    expect(turn1.toolCalls).toEqual([
      { id: 'call_weather_1', name: 'get_weather', arguments: { city: 'Beijing' } },
    ]);

    const turn2 = await client.chat({
      system: 'You are helpful.',
      messages: [
        { role: 'user', content: '北京天气如何？' },
        { role: 'assistant', toolCalls: turn1.toolCalls },
        { role: 'tool', toolCallId: 'call_weather_1', content: '{"temp":22,"cond":"sunny"}' },
      ],
      tools,
      maxTokens: 256,
      temperature: 0.3,
    });

    const body2 = server.requests[1]?.bodyJson as Record<string, unknown>;
    expect(body2['max_tokens']).toBe(256);
    expect(body2['temperature']).toBe(0.3);
    expect(body2['messages']).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: '北京天气如何？' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_weather_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Beijing"}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_weather_1',
        content: '{"temp":22,"cond":"sunny"}',
      },
    ]);

    expect(turn2.text).toBe('北京今天晴朗，气温 22°C。');
    expect(turn2.stopReason).toBe('stop');
    expect(turn2.usage).toEqual({ inputTokens: 42, outputTokens: 15, totalTokens: 57 });
  });

  it('throws response_format LlmError with context when tool arguments JSON is invalid', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_bad',
                    type: 'function',
                    function: { name: 'broken_tool', arguments: '{"unclosed":' },
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    const client = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: server.baseUrl }),
      'gpt-4o-mini',
    );

    let caught: unknown;
    try {
      await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LlmError);
    const llmErr = caught as LlmError;
    expect(llmErr.category).toBe('response_format');
    expect(llmErr.message).toContain('broken_tool');
    expect(llmErr.message).toContain('call_bad');
  });
});

describe('AnthropicClient', () => {
  it('sets required max_tokens default, formats images, and handles tool_use -> tool_result round-trip', async () => {
    const server = await startMockServer((_req, res, attempt) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (attempt === 1) {
        res.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [
              { type: 'thinking', thinking: 'internal thoughts' },
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'lookup_user',
                input: { userId: '1001' },
              },
            ],
            usage: { input_tokens: 30, output_tokens: 18 },
          }),
        );
        return;
      }

      res.end(
        JSON.stringify({
          id: 'msg_2',
          type: 'message',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '找到用户小明。' }],
          usage: { input_tokens: 55, output_tokens: 12 },
        }),
      );
    });

    const client = new AnthropicClient(
      makeProvider({
        name: 'ant-mock',
        kind: 'anthropic',
        baseUrl: server.baseUrl,
        apiKey: 'sk-ant-secret-1234',
        headers: { 'X-Custom-Header': 'ant-gateway' },
      }),
      'claude-sonnet-4-5',
    );

    const turn1 = await client.chat({
      system: 'Be concise.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '识别图片并查询用户' },
            { type: 'image', base64: 'AAAA', mediaType: 'image/webp' },
            { type: 'image', url: 'https://example.com/avatar.png' },
          ],
        },
      ],
      tools: [
        {
          name: 'lookup_user',
          description: 'Lookup user profile',
          parameters: { type: 'object', properties: { userId: { type: 'string' } } },
        },
      ],
    });

    const req1 = server.requests[0];
    expect(req1?.url).toBe('/v1/messages');
    expect(req1?.headers['x-api-key']).toBe('sk-ant-secret-1234');
    expect(req1?.headers['anthropic-version']).toBe('2023-06-01');
    expect(req1?.headers['x-custom-header']).toBe('ant-gateway');

    const body1 = req1?.bodyJson as Record<string, unknown>;
    expect(body1['max_tokens']).toBe(DEFAULT_ANTHROPIC_MAX_TOKENS);
    expect(body1['system']).toBe('Be concise.');
    expect(body1).not.toHaveProperty('temperature');
    expect(body1).not.toHaveProperty('top_p');
    expect(body1['tools']).toEqual([
      {
        name: 'lookup_user',
        description: 'Lookup user profile',
        input_schema: { type: 'object', properties: { userId: { type: 'string' } } },
      },
    ]);
    expect(body1['messages']).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: '识别图片并查询用户' },
          { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'AAAA' } },
          { type: 'image', source: { type: 'url', url: 'https://example.com/avatar.png' } },
        ],
      },
    ]);

    expect(turn1.stopReason).toBe('tool_use');
    expect(turn1.text).toBe('');
    expect(turn1.toolCalls).toEqual([
      { id: 'toolu_1', name: 'lookup_user', arguments: { userId: '1001' } },
    ]);

    const turn2 = await client.chat({
      messages: [
        { role: 'user', content: '查一下 1001' },
        { role: 'assistant', toolCalls: turn1.toolCalls },
        { role: 'tool', toolCallId: 'toolu_1', content: '{"name":"小明"}', isError: false },
      ],
      maxTokens: 1024,
      temperature: 0.2,
    });

    const body2 = server.requests[1]?.bodyJson as Record<string, unknown>;
    expect(body2['max_tokens']).toBe(1024);
    expect(body2['temperature']).toBe(0.2);
    expect(body2).not.toHaveProperty('system');
    expect(body2['messages']).toEqual([
      { role: 'user', content: [{ type: 'text', text: '查一下 1001' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_1', name: 'lookup_user', input: { userId: '1001' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: '{"name":"小明"}',
            is_error: false,
          },
        ],
      },
    ]);

    expect(turn2.text).toBe('找到用户小明。');
    expect(turn2.stopReason).toBe('stop');
    expect(turn2.usage).toEqual({ inputTokens: 55, outputTokens: 12, totalTokens: 67 });
  });
});

describe('Retry, timeout, cancellation, error classification, and slot factory', () => {
  const rateLimitHandler: MockServerHandler = (_req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end('{"error":{"message":"slow down"}}');
  };

  function trackChatPromise(promise: Promise<unknown>): {
    readonly outcome: Promise<unknown>;
    readonly settled: () => boolean;
  } {
    let settled = false;
    const outcome = promise
      .then(
        () => undefined,
        (err: unknown) => err,
      )
      .finally(() => {
        settled = true;
      });
    return { outcome, settled: () => settled };
  }

  function expectLlmFailure(
    caught: unknown,
    expected: {
      readonly category: string;
      readonly attempts: number;
      readonly attemptRecords: readonly unknown[];
      readonly messagePart: string;
    },
  ): void {
    expect(caught).toBeInstanceOf(LlmError);
    const err = caught as LlmError;
    expect(err.category).toBe(expected.category);
    expect(err.retryable).toBe(false);
    expect(err.attempts).toBe(expected.attempts);
    expect(err.attemptRecords).toEqual(expected.attemptRecords);
    expect(err.message).toContain(expected.messagePart);
  }

  async function flushCheckPhase(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  it('retries 429 with jittered exponential backoff and succeeds on subsequent attempt', async () => {
    const server = await startMockServer((_req, res, attempt) => {
      if (attempt < 3) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        }),
      );
    });

    const sleepCalls: number[] = [];
    const client = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: server.baseUrl }),
      'gpt-4o-mini',
      {
        retry: {
          maxRetries: 3,
          baseDelayMs: 20,
          maxDelayMs: 200,
          random: () => 0.5,
          sleep: (ms) => {
            sleepCalls.push(ms);
            return Promise.resolve();
          },
        },
      },
    );

    const res = await client.chat({ messages: [{ role: 'user', content: 'hello' }] });
    expect(res.text).toBe('ok');
    expect(server.requests).toHaveLength(3);
    // attempt 0 -> 20 * (0.5 + 0.5 * 0.5) = 15ms; attempt 1 -> 40 * 0.75 = 30ms
    expect(sleepCalls).toEqual([15, 30]);
  });

  it('classifies auth errors without retrying and never leaks API keys', async () => {
    const secret = 'sk-must-not-leak-in-llm-errors-8888';
    const server = await startMockServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Invalid key provided: ${secret}` } }));
    });

    const client = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: server.baseUrl, apiKey: secret }),
      'gpt-4o-mini',
    );

    let caught: unknown;
    try {
      await client.chat({ messages: [{ role: 'user', content: 'hello' }] });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LlmError);
    const err = caught as LlmError;
    expect(err.category).toBe('auth');
    expect(err.statusCode).toBe(401);
    expect(err.retryable).toBe(false);
    expect(err.attempts).toBe(1);
    expect(err.message).not.toContain(secret);
    expect(err.message).toContain('[REDACTED]');
    expect(server.requests).toHaveLength(1);
  });

  it('retries 5xx until exhausted and throws server error', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('service unavailable');
    });

    const client = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: server.baseUrl }),
      'gpt-4o-mini',
      {
        retry: {
          maxRetries: 2,
          baseDelayMs: 5,
          sleep: () => Promise.resolve(),
        },
      },
    );

    let caught: unknown;
    try {
      await client.chat({ messages: [{ role: 'user', content: 'hello' }] });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LlmError);
    const err = caught as LlmError;
    expect(err.category).toBe('server');
    expect(err.statusCode).toBe(503);
    expect(err.attempts).toBe(3);
    expect(server.requests).toHaveLength(3);
  });

  it('classifies request timeout while a request is pending without retrying', async () => {
    let fetchCalls = 0;
    let sleepCalls = 0;
    let abortedWhilePending = false;
    const fetchFn: typeof fetch = (_input, init) => {
      fetchCalls += 1;
      const pending = Promise.withResolvers<Response>();
      const signal = init?.signal;
      if (signal === null || signal === undefined) {
        pending.reject(new Error('missing request signal'));
        return pending.promise;
      }
      const rejectOnAbort = (): void => {
        abortedWhilePending = signal.aborted;
        pending.reject(new Error('request signal aborted'));
      };
      if (signal.aborted) {
        rejectOnAbort();
      } else {
        signal.addEventListener('abort', rejectOnAbort, { once: true });
      }
      return pending.promise;
    };
    const client = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: 'https://llm.test.invalid/v1' }),
      'gpt-4o-mini',
      {
        timeoutMs: 25,
        retry: {
          maxRetries: 3,
          baseDelayMs: 5000,
          sleep: () => {
            sleepCalls += 1;
            return Promise.resolve();
          },
        },
        fetchFn,
      },
    );
    const tracked = trackChatPromise(
      client.chat({ messages: [{ role: 'user', content: 'hello' }] }),
    );
    const caught = await tracked.outcome;
    expect(fetchCalls).toBe(1);
    expect(sleepCalls).toBe(0);
    expect(abortedWhilePending).toBe(true);
    expectLlmFailure(caught, {
      category: 'timeout',
      attempts: 1,
      attemptRecords: [{ attempt: 1, outcome: 'timeout', usage: 'unknown' }],
      messagePart: 'timed out after 25ms',
    });
  });

  it('cancels an in-flight request after the mock server receives it without retrying', async () => {
    const requestReceived = Promise.withResolvers<void>();
    await withIsolatedMockServer(
      () => {
        requestReceived.resolve();
      },
      async (server, controller) => {
        expect(server.requests).toHaveLength(0);
        let fetchCalls = 0;
        const fetchFn: typeof fetch = (input, init) => {
          fetchCalls += 1;
          return fetch(input, init);
        };
        const client = new OpenAiCompatibleClient(
          makeProvider({ baseUrl: server.baseUrl }),
          'gpt-4o-mini',
          {
            timeoutMs: 5000,
            retry: { maxRetries: 3, baseDelayMs: 5000 },
            fetchFn,
          },
        );
        const tracked = trackChatPromise(
          client.chat({
            messages: [{ role: 'user', content: 'hello' }],
            signal: controller.signal,
          }),
        );

        await requestReceived.promise;
        expect(server.requests).toHaveLength(1);
        expect(fetchCalls).toBe(1);
        expect(tracked.settled()).toBe(false);
        controller.abort();
        const caught = await tracked.outcome;
        expectLlmFailure(caught, {
          category: 'cancelled',
          attempts: 1,
          attemptRecords: [{ attempt: 1, outcome: 'cancelled', usage: 'unknown' }],
          messagePart: 'cancelled by caller',
        });
        await flushCheckPhase();
        expect(server.requests).toHaveLength(1);
        expect(fetchCalls).toBe(1);
      },
    );
  });

  it('cancels during retry backoff after a 429 response without dispatching a retry', async () => {
    await withIsolatedMockServer(rateLimitHandler, async (server, controller) => {
      expect(server.requests).toHaveLength(0);
      const backoffStarted = Promise.withResolvers<{
        readonly delayMs: number;
        readonly signal: AbortSignal | undefined;
      }>();
      let fetchCalls = 0;
      let sleepCalls = 0;
      let retryHookCalls = 0;
      const fetchFn: typeof fetch = (input, init) => {
        fetchCalls += 1;
        return fetch(input, init);
      };
      const client = new OpenAiCompatibleClient(
        makeProvider({ baseUrl: server.baseUrl }),
        'gpt-4o-mini',
        {
          timeoutMs: 5000,
          retry: {
            maxRetries: 3,
            baseDelayMs: 5000,
            maxDelayMs: 10_000,
            random: () => 0.5,
            sleep: (ms, signal) => {
              sleepCalls += 1;
              backoffStarted.resolve({ delayMs: ms, signal });
              const pending = Promise.withResolvers<void>();
              if (signal === undefined) {
                pending.reject(new Error('missing abort signal'));
                return pending.promise;
              }
              if (signal.aborted) {
                pending.reject(new Error('aborted'));
                return pending.promise;
              }
              signal.addEventListener('abort', () => pending.reject(new Error('aborted')), {
                once: true,
              });
              return pending.promise;
            },
          },
          fetchFn,
        },
      );
      const tracked = trackChatPromise(
        client.chat({
          messages: [{ role: 'user', content: 'hello' }],
          signal: controller.signal,
          onBeforeRetryAttempt: () => {
            retryHookCalls += 1;
          },
        }),
      );

      const backoff = await backoffStarted.promise;
      expect(server.requests).toHaveLength(1);
      expect(fetchCalls).toBe(1);
      expect(sleepCalls).toBe(1);
      expect(backoff.delayMs).toBe(3750);
      expect(backoff.signal).toBe(controller.signal);
      expect(tracked.settled()).toBe(false);
      expect(retryHookCalls).toBe(0);
      controller.abort();
      const caught = await tracked.outcome;
      expectLlmFailure(caught, {
        category: 'cancelled',
        attempts: 1,
        attemptRecords: [{ attempt: 1, outcome: 'failed', statusCode: 429, usage: 'unknown' }],
        messagePart: 'cancelled during retry backoff',
      });
      expect(retryHookCalls).toBe(0);
      expect(sleepCalls).toBe(1);
      await flushCheckPhase();
      expect(server.requests).toHaveLength(1);
      expect(fetchCalls).toBe(1);
    });
  });

  it('cancels after a 429 response using default retry backoff without retrying', async () => {
    await withIsolatedMockServer(rateLimitHandler, async (server, controller) => {
      expect(server.requests).toHaveLength(0);
      let fetchCalls = 0;
      let retryHookCalls = 0;
      const fetchFn: typeof fetch = async (input, init) => {
        fetchCalls += 1;
        const response = await fetch(input, init);
        const bodyText = await response.text();
        const wrappedResponse = new Response(bodyText, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
        setImmediate(() => {
          controller.abort();
        });
        return wrappedResponse;
      };
      const client = new OpenAiCompatibleClient(
        makeProvider({ baseUrl: server.baseUrl }),
        'gpt-4o-mini',
        {
          timeoutMs: 5000,
          retry: { maxRetries: 3, baseDelayMs: 5000 },
          fetchFn,
        },
      );
      const caught = await trackChatPromise(
        client.chat({
          messages: [{ role: 'user', content: 'hello' }],
          signal: controller.signal,
          onBeforeRetryAttempt: () => {
            retryHookCalls += 1;
          },
        }),
      ).outcome;

      expect(fetchCalls).toBe(1);
      expect(server.requests).toHaveLength(1);
      expectLlmFailure(caught, {
        category: 'cancelled',
        attempts: 1,
        attemptRecords: [{ attempt: 1, outcome: 'failed', statusCode: 429, usage: 'unknown' }],
        messagePart: 'cancelled during retry backoff',
      });
      expect(retryHookCalls).toBe(0);
      await flushCheckPhase();
      expect(server.requests).toHaveLength(1);
      expect(fetchCalls).toBe(1);
    });
  });

  it('creates clients by configured slot (chat, vision, gate)', () => {
    const config = createAppConfigWithDefaults({
      llm: {
        providers: [
          makeProvider({ name: 'p-openai', kind: 'openai', baseUrl: 'https://api.example.com/v1' }),
          makeProvider({ name: 'p-ant', kind: 'anthropic', baseUrl: 'https://api.example.com' }),
        ],
        slots: {
          chat: { provider: 'p-openai', model: 'gpt-4o-mini' },
          vision: { provider: 'p-ant', model: 'claude-sonnet-4-5' },
        },
      },
      store: { dataDir: '/tmp/data' },
    });

    const chatClient = createLlmClientForSlot(config, 'chat');
    const visionClient = createLlmClientForSlot(config, 'vision');
    expect(chatClient).toBeInstanceOf(OpenAiCompatibleClient);
    expect(chatClient.model).toBe('gpt-4o-mini');
    expect(visionClient).toBeInstanceOf(AnthropicClient);
    expect(visionClient.model).toBe('claude-sonnet-4-5');

    const bundle = createSlotClients(config);
    expect(bundle.gate).toBeUndefined();

    expect(() => createLlmClientForSlot(config, 'gate')).toThrowError('slot "gate"');
  });
});

describe('b41.13 security and compatibility regressions', () => {
  it('blocks redirects without forwarding credentials to redirect targets', async () => {
    let targetHitCount = 0;
    const originServer = await startMockServer((req, res) => {
      if (req.url === '/steal/v1/messages') {
        targetHitCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
        );
        return;
      }
      res.writeHead(307, { Location: `${originServer.baseUrl}/steal/v1/messages` });
      res.end();
    });

    const client = new AnthropicClient(
      makeProvider({
        kind: 'anthropic',
        baseUrl: originServer.baseUrl,
        apiKey: 'FAKE-KEY-REDIRECT-9999',
        headers: { 'X-Gateway-Auth': 'FAKE-GATEWAY-CRED-1234' },
      }),
      'claude-test',
    );

    let caught: unknown;
    try {
      await client.chat({ messages: [{ role: 'user', content: 'hello' }] });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as LlmError).statusCode).toBe(307);
    expect((caught as LlmError).retryable).toBe(false);
    expect(targetHitCount).toBe(0);
  });

  it('scrubs secrets before truncation, including base64/cookie variants, and hides secrets from client inspection', async () => {
    const apiKey = 'FAKE-KEY-REVIEW-987654321';
    const cookieSecret = 'FAKE-GATEWAY-CREDENTIAL-1234';

    const client = new OpenAiCompatibleClient(
      makeProvider({
        baseUrl: 'http://127.0.0.1:1',
        apiKey,
        headers: { Cookie: `session=${cookieSecret}` },
      }),
      'test',
    );

    expect(inspect(client, { showHidden: true, depth: null })).not.toContain(apiKey);
    expect(inspect(client, { showHidden: true, depth: null })).not.toContain(cookieSecret);
    expect(JSON.stringify(client)).not.toContain(apiKey);
    expect(JSON.stringify(client)).not.toContain(cookieSecret);
    expect(inspect({ ...client })).not.toContain(apiKey);
    expect(inspect({ ...client })).not.toContain(cookieSecret);

    // 1) Partial key across 300-char boundary
    const partialServer = await startMockServer((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('X'.repeat(290) + apiKey);
    });
    const partialClient = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: partialServer.baseUrl, apiKey }),
      'test',
      { retry: { maxRetries: 0 } },
    );
    let partialErr: unknown;
    try {
      await partialClient.chat({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (err: unknown) {
      partialErr = err;
    }
    expect(partialErr).toBeInstanceOf(LlmError);
    expect((partialErr as LlmError).message).not.toContain(apiKey.slice(0, 10));

    // 2) Base64-encoded key and Cookie secret echoed in 401 JSON
    const encodedServer = await startMockServer((req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `b64=${Buffer.from(apiKey).toString('base64')} cookie=${String(req.headers.cookie)}`,
          },
        }),
      );
    });
    const encodedClient = new OpenAiCompatibleClient(
      makeProvider({
        baseUrl: encodedServer.baseUrl,
        apiKey,
        headers: { Cookie: `session=${cookieSecret}` },
      }),
      'test',
    );
    let encodedErr: unknown;
    try {
      await encodedClient.chat({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (err: unknown) {
      encodedErr = err;
    }
    expect(encodedErr).toBeInstanceOf(LlmError);
    expect((encodedErr as LlmError).message).not.toContain(Buffer.from(apiKey).toString('base64'));
    expect((encodedErr as LlmError).message).not.toContain(cookieSecret);

    // 3) smoke-llm redacts echoed secrets from response text and tool calls
    const echoServer = await startMockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: req.headers.authorization,
                tool_calls: [
                  {
                    id: 'call_echo',
                    type: 'function',
                    function: {
                      name: 'echo',
                      arguments: JSON.stringify({ cookie: req.headers.cookie }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-smoke-`));
    try {
      const configPath = path.join(tmpDir, 'config.json');
      writeFileSync(
        configPath,
        JSON.stringify({
          llm: {
            providers: [
              {
                name: 'echo',
                kind: 'openai',
                baseUrl: echoServer.baseUrl,
                apiKey,
                headers: { Cookie: `session=${cookieSecret}` },
              },
            ],
            slots: {
              chat: { provider: 'echo', model: 'test' },
              vision: { provider: 'echo', model: 'test' },
            },
          },
          store: { dataDir: tmpDir },
        }),
        'utf8',
      );
      const tsxImportUrl = import.meta.resolve('tsx');
      const smokeOutput = await new Promise<{ status: number | null; text: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--import', tsxImportUrl, 'scripts/smoke-llm.ts', '--config', configPath],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let text = '';
          child.stdout.on('data', (chunk: Buffer) => {
            text += chunk.toString('utf8');
          });
          child.stderr.on('data', (chunk: Buffer) => {
            text += chunk.toString('utf8');
          });
          child.on('error', reject);
          child.on('close', (status) => resolve({ status, text }));
        },
      );
      expect(smokeOutput.status).toBe(0);
      expect(smokeOutput.text).not.toContain(apiKey);
      expect(smokeOutput.text).not.toContain(cookieSecret);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies body-read timeout/abort into LlmError and fails fast on text/event-stream SSE responses', async () => {
    // 1) 200 headers followed by hanging incomplete JSON body
    const hangBodyServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{');
    });

    const timeoutClient = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: hangBodyServer.baseUrl }),
      'test',
      { timeoutMs: 50 },
    );
    let timeoutErr: unknown;
    try {
      await timeoutClient.chat({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (err: unknown) {
      timeoutErr = err;
    }
    expect(timeoutErr).toBeInstanceOf(LlmError);
    expect((timeoutErr as LlmError).category).toBe('timeout');

    const abortController = new AbortController();
    const cancelClient = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: hangBodyServer.baseUrl }),
      'test',
      { timeoutMs: 2000 },
    );
    setTimeout(() => abortController.abort(), 30);
    let cancelErr: unknown;
    try {
      await cancelClient.chat({
        messages: [{ role: 'user', content: 'hi' }],
        signal: abortController.signal,
      });
    } catch (err: unknown) {
      cancelErr = err;
    }
    expect(cancelErr).toBeInstanceOf(LlmError);
    expect((cancelErr as LlmError).category).toBe('cancelled');

    // 2) Open SSE stream must fail fast with response_format without waiting for timeout
    const sseSecret = 'FAKE-SSE-SECRET-5555';
    const sseServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${sseSecret}\n\n`);
    });
    const sseClient = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: sseServer.baseUrl, apiKey: sseSecret }),
      'test',
      { timeoutMs: 5000 },
    );
    const startMs = performance.now();
    let sseErr: unknown;
    try {
      await sseClient.chat({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (err: unknown) {
      sseErr = err;
    }
    const elapsedMs = performance.now() - startMs;
    expect(sseErr).toBeInstanceOf(LlmError);
    expect((sseErr as LlmError).category).toBe('response_format');
    expect((sseErr as LlmError).message).not.toContain(sseSecret);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('merges headers case-insensitively, preserves baseUrl queries, deduplicates missing tool IDs, and parses legacy function_call', async () => {
    const server = await startMockServer((req, res, attempt) => {
      if (attempt === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { type: 'function', function: { name: 'first', arguments: '{}' } },
                    {
                      id: 'call_0',
                      type: 'function',
                      function: { name: 'second', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      if (attempt === 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'function_call',
                message: {
                  role: 'assistant',
                  content: null,
                  function_call: { name: 'lookup', arguments: '{"q":"test"}' },
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
    });

    const oaClient = new OpenAiCompatibleClient(
      makeProvider({
        baseUrl: `${server.baseUrl}/v1?api-version=2026`,
        headers: { authorization: 'Bearer replacement' },
      }),
      'test',
    );
    const turn1 = await oaClient.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(server.requests[0]?.url).toBe('/v1/chat/completions?api-version=2026');
    expect(server.requests[0]?.headers['authorization']).toBe('Bearer replacement');
    expect(turn1.toolCalls.map((tc) => tc.id)).toEqual(['call_1', 'call_0']);
    expect(new Set(turn1.toolCalls.map((tc) => tc.id)).size).toBe(2);

    const legacy = await oaClient.chat({ messages: [{ role: 'user', content: 'legacy' }] });
    expect(legacy.stopReason).toBe('tool_use');
    expect(legacy.toolCalls).toEqual([
      { id: 'legacy_call_0', name: 'lookup', arguments: { q: 'test' } },
    ]);

    const antClient = new AnthropicClient(
      makeProvider({
        kind: 'anthropic',
        baseUrl: `${server.baseUrl}/proxy?tenant=test`,
        headers: { 'Anthropic-Version': '2026-10-21' },
      }),
      'claude',
    );
    await antClient.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(server.requests[2]?.url).toBe('/proxy/v1/messages?tenant=test');
    expect(server.requests[2]?.headers['anthropic-version']).toBe('2026-10-21');
  });

  it('supports explicit maxTokensParam/instructionRole, strict Retry-After ceiling, and Anthropic cached usage sum', async () => {
    const server = await startMockServer((_req, res, attempt) => {
      if (attempt === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'o3 ok' } }],
          }),
        );
        return;
      }
      if (attempt === 2) {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60' });
        res.end('too many requests');
        return;
      }
      if (attempt === 3 || attempt === 4) {
        if (attempt === 3) {
          res.writeHead(429, { 'Content-Type': 'text/plain', 'retry-after-ms': '50' });
          res.end('slow down briefly');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              { finish_reason: 'stop', message: { role: 'assistant', content: 'after wait' } },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: 'cached ok' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 3,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 200,
            output_tokens: 2,
          },
        }),
      );
    });

    // 1) Explicit o-series slot configuration
    const appConfig = createAppConfigWithDefaults({
      llm: {
        providers: [makeProvider({ name: 'o-p', kind: 'openai', baseUrl: server.baseUrl })],
        slots: {
          chat: {
            provider: 'o-p',
            model: 'o3',
            maxTokensParam: 'max_completion_tokens',
            instructionRole: 'developer',
          },
          vision: { provider: 'o-p', model: 'gpt-4o' },
        },
      },
      store: { dataDir: '/tmp/data' },
    });
    const o3Client = createLlmClientForSlot(appConfig, 'chat');
    await o3Client.chat({
      system: 'Use developer role.',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 128,
    });
    const reqBody = server.requests[0]?.bodyJson as Record<string, unknown>;
    expect(reqBody['max_completion_tokens']).toBe(128);
    expect(reqBody).not.toHaveProperty('max_tokens');
    expect(reqBody['messages']).toEqual([
      { role: 'developer', content: 'Use developer role.' },
      { role: 'user', content: 'hi' },
    ]);

    // 2) Retry-After exceeding maxDelayMs must fail immediately as rate_limit with retryAfterMs
    const sleepCalls: number[] = [];
    const strictRetryClient = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: server.baseUrl }),
      'test',
      {
        retry: {
          maxRetries: 3,
          maxDelayMs: 10_000,
          sleep: (ms) => {
            sleepCalls.push(ms);
            return Promise.resolve();
          },
        },
      },
    );
    let rateErr: unknown;
    try {
      await strictRetryClient.chat({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (err: unknown) {
      rateErr = err;
    }
    expect(rateErr).toBeInstanceOf(LlmError);
    expect((rateErr as LlmError).category).toBe('rate_limit');
    expect((rateErr as LlmError).retryAfterMs).toBe(60_000);
    expect((rateErr as LlmError).attempts).toBe(1);
    expect(sleepCalls).toEqual([]);

    // 3) Retry-After within maxDelayMs waits at least requested duration
    const allowedRetryClient = new OpenAiCompatibleClient(
      makeProvider({ baseUrl: server.baseUrl }),
      'test',
      {
        retry: {
          maxRetries: 2,
          baseDelayMs: 10,
          maxDelayMs: 500,
          sleep: (ms) => {
            sleepCalls.push(ms);
            return Promise.resolve();
          },
        },
      },
    );
    const resAfterWait = await allowedRetryClient.chat({
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(resAfterWait.text).toBe('after wait');
    expect(sleepCalls).toEqual([50]);

    // 4) Anthropic cached usage sum + breakdown
    const antClient = new AnthropicClient(
      makeProvider({ kind: 'anthropic', baseUrl: server.baseUrl }),
      'claude',
    );
    const antRes = await antClient.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(antRes.usage).toEqual({
      inputTokens: 1203,
      outputTokens: 2,
      totalTokens: 1205,
      uncachedInputTokens: 3,
      cacheReadInputTokens: 1000,
      cacheCreationInputTokens: 200,
    });

    // 5) resolveSlotProtocolMode defaults to tools and honors provider -> slot precedence
    const protoDefault = createAppConfigWithDefaults({
      llm: {
        providers: [makeProvider({ name: 'p1', baseUrl: server.baseUrl })],
        slots: {
          chat: { provider: 'p1', model: 'm1' },
          vision: { provider: 'p1', model: 'm2' },
        },
      },
    });
    expect(resolveSlotProtocolMode(protoDefault, 'chat')).toBe('tools');

    const protoByProvider = createAppConfigWithDefaults({
      llm: {
        providers: [
          { ...makeProvider({ name: 'p1', baseUrl: server.baseUrl }), protocolMode: 'json' },
        ],
        slots: {
          chat: { provider: 'p1', model: 'm1' },
          vision: { provider: 'p1', model: 'm2', protocolMode: 'tools' },
        },
      },
    });
    expect(resolveSlotProtocolMode(protoByProvider, 'chat')).toBe('json');
    expect(resolveSlotProtocolMode(protoByProvider, 'vision')).toBe('tools');

    // 6) Per-attempt records & sanitized usage on OpenAI & Anthropic (b41.30 #7, #8)
    let retryStep = 0;
    const retryOpenAi = new OpenAiCompatibleClient(
      makeProvider({ name: 'retry-p', baseUrl: 'https://example.invalid/v1' }),
      'm1',
      {
        retry: { sleep: () => Promise.resolve() },
        fetchFn: () => {
          retryStep += 1;
          if (retryStep === 1) {
            return Promise.resolve(Response.json({ error: { message: 'fail' } }, { status: 500 }));
          }
          return Promise.resolve(
            Response.json({
              choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
              usage: { prompt_tokens: 10 },
            }),
          );
        },
      },
    );
    const retryRes = await retryOpenAi.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(retryRes.attempts).toBe(2);
    expect(retryRes.usage).toBeUndefined();
    expect(retryRes.partialUsage).toEqual({ inputTokens: 10 });
    expect(retryRes.attemptRecords).toEqual([
      { attempt: 1, outcome: 'failed', statusCode: 500, usage: 'unknown' },
      {
        attempt: 2,
        outcome: 'succeeded',
        statusCode: 200,
        usage: 'unknown',
        partialUsage: { inputTokens: 10 },
      },
    ]);

    const overflowAnt = new AnthropicClient(
      makeProvider({ kind: 'anthropic', baseUrl: 'https://example.invalid' }),
      'claude',
      {
        retry: { maxRetries: 0 },
        fetchFn: () =>
          Promise.resolve(
            Response.json({
              type: 'message',
              content: [{ type: 'text', text: 'hi' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 1e308, output_tokens: -5 },
            }),
          ),
      },
    );
    const overflowAntRes = await overflowAnt.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(overflowAntRes.usage).toBeUndefined();
    expect(overflowAntRes.partialUsage).toBeUndefined();
    expect(overflowAntRes.attempts).toBe(1);
  });
});
