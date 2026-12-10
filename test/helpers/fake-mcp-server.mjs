#!/usr/bin/env node
// Fake MCP server for tests: line-delimited JSON-RPC 2.0 over stdin/stdout.
// Only Node built-ins are used, because the tests copy this file into a temporary
// extension directory that runs under `node --permission`; relative imports and any
// read outside the extension/work directories would be rejected at runtime.
import { spawn } from 'node:child_process';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { setInterval } from 'node:timers';

const argv = process.argv.slice(2);
const hangInit = argv.includes('--hang-init');
const ignoreShutdown = argv.includes('--ignore-shutdown');

const HUGE_TEXT_CHARS = 3 * 1024 * 1024;
const STDERR_FLOOD_TARGET_BYTES = 1024 * 1024;
const PROTOCOL_VERSION_FALLBACK = '2025-06-18';

const TOOL_NAMES = [
  'echo',
  'is_error',
  'non_text',
  'hang',
  'crash',
  'huge',
  'garbage',
  'stderr_flood',
  'env_keys',
  'probe',
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function getErrnoCode(error) {
  if (typeof error === 'object' && error !== null && typeof error.code === 'string') {
    return error.code;
  }
  return 'UNKNOWN';
}

async function probe(args) {
  const op = String(args.op ?? '');
  const target = String(args.target ?? '');
  try {
    switch (op) {
      case 'read':
        readFileSync(target);
        return textResult('ok');
      case 'write':
        writeFileSync(target, 'probe');
        return textResult('ok');
      case 'spawn':
        spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
        return textResult('ok');
      case 'symlink': {
        // Link creation must be rejected by the sandbox; the destination lives outside it.
        const destination = path.join(os.homedir(), '.ir1s-symlink-probe-target.txt');
        symlinkSync(destination, target);
        return textResult('ok');
      }
      case 'connect': {
        const port = Number(target);
        await new Promise((resolve, reject) => {
          const socket = net.connect({ port, host: '127.0.0.1' });
          socket.once('connect', () => {
            socket.destroy();
            resolve();
          });
          socket.once('error', (error) => {
            socket.destroy();
            reject(error);
          });
        });
        return textResult('ok');
      }
      default:
        return errorResult('EBADOP');
    }
  } catch (error) {
    return errorResult(getErrnoCode(error));
  }
}

async function callTool(name, args) {
  switch (name) {
    case 'echo':
      return textResult(String(args.text ?? ''));
    case 'is_error':
      return errorResult('fake tool failure');
    case 'non_text':
      return {
        content: [
          { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUg==', mimeType: 'image/png' },
          { type: 'text', text: 'non-text caption' },
        ],
      };
    case 'hang':
      return undefined;
    case 'crash':
      process.exit(7);
      return undefined;
    case 'huge':
      return textResult('x'.repeat(HUGE_TEXT_CHARS));
    case 'garbage':
      process.stdout.write('this is not json\n');
      process.stdout.write('neither is this\n');
      return textResult('garbage survived');
    case 'stderr_flood': {
      const secret = String(args.secret ?? '');
      const line = `stderr-flood ${secret} ${'d'.repeat(960)}\n`;
      const repetitions = Math.ceil(STDERR_FLOOD_TARGET_BYTES / line.length);
      for (let index = 0; index < repetitions; index += 1) {
        process.stderr.write(line);
      }
      return textResult('stderr flooded');
    }
    case 'env_keys':
      return textResult(JSON.stringify(Object.keys(process.env)));
    case 'probe':
      return probe(args);
    default:
      return errorResult('EUNKNOWNTOOL');
  }
}

async function handleMessage(message) {
  const id = message.id;
  const method = message.method;
  if (typeof method !== 'string') {
    return;
  }
  if (method.startsWith('notifications/')) {
    return;
  }

  switch (method) {
    case 'initialize': {
      if (hangInit) {
        return;
      }
      const requested = message.params?.protocolVersion;
      sendResult(id, {
        protocolVersion: typeof requested === 'string' ? requested : PROTOCOL_VERSION_FALLBACK,
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-mcp-server', version: '1.0.0' },
      });
      return;
    }
    case 'ping':
      sendResult(id, {});
      return;
    case 'tools/list':
      sendResult(id, {
        tools: TOOL_NAMES.map((name) => ({
          name,
          description: `fake tool ${name}`,
          inputSchema: { type: 'object', properties: {} },
        })),
      });
      return;
    case 'tools/call': {
      const toolName = message.params?.name;
      const args = message.params?.arguments ?? {};
      const result = await callTool(String(toolName ?? ''), args);
      if (result === undefined) {
        return;
      }
      sendResult(id, result);
      return;
    }
    default:
      sendError(id, -32601, `Method not found: ${method}`);
  }
}

function holdProcessAlive() {
  process.on('SIGTERM', () => undefined);
  process.on('SIGINT', () => undefined);
  setInterval(() => undefined, 1000);
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();

reader.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stderr.write('fake-mcp-server: dropping non-JSON input line\n');
    return;
  }
  chain = chain.then(() => handleMessage(parsed)).catch(() => undefined);
});

reader.on('close', () => {
  if (ignoreShutdown) {
    holdProcessAlive();
    return;
  }
  process.exit(0);
});
