import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

interface TcpEntry {
  readonly proto: 'tcp' | 'tcp6';
  readonly localIp: string;
  readonly localPort: number;
  readonly remIp: string;
  readonly remPort: number;
  readonly state: string;
  readonly tupleKey: string;
  readonly localEndpoint: string;
}

interface EphemeralRange {
  readonly min: number;
  readonly max: number;
  readonly source: string;
}

const PROC_NET_TCP = '/proc/net/tcp';
const PROC_NET_TCP6 = '/proc/net/tcp6';
const PROC_LOCAL_PORT_RANGE = '/proc/sys/net/ipv4/ip_local_port_range';

function readEphemeralRange(): EphemeralRange {
  try {
    const raw = readFileSync(PROC_LOCAL_PORT_RANGE, 'utf8').trim();
    const parts = raw.split(/\s+/);
    const min = Number(parts[0]);
    const max = Number(parts[1]);
    if (Number.isInteger(min) && Number.isInteger(max) && min > 0 && max >= min) {
      return { min, max, source: PROC_LOCAL_PORT_RANGE };
    }
  } catch {
    // Fall back to standard Linux default range if sysctl file is unreadable.
  }
  return { min: 32768, max: 60999, source: 'fallback(32768..60999)' };
}

function decodeIpv4Hex(hexIp: string): string {
  if (hexIp.length !== 8) {
    return hexIp;
  }
  const b0 = Number.parseInt(hexIp.slice(6, 8), 16);
  const b1 = Number.parseInt(hexIp.slice(4, 6), 16);
  const b2 = Number.parseInt(hexIp.slice(2, 4), 16);
  const b3 = Number.parseInt(hexIp.slice(0, 2), 16);
  return `${b0}.${b1}.${b2}.${b3}`;
}

function normalizeIp(proto: 'tcp' | 'tcp6', hexIp: string): string {
  if (proto === 'tcp') {
    return decodeIpv4Hex(hexIp);
  }
  if (hexIp === '00000000000000000000000001000000') {
    return '::1';
  }
  if (hexIp === '00000000000000000000000000000000') {
    return '::';
  }
  if (hexIp.startsWith('0000000000000000FFFF0000') && hexIp.length === 32) {
    return `::ffff:${decodeIpv4Hex(hexIp.slice(24))}`;
  }
  return hexIp;
}

function parseProcNetTcpFile(filePath: string, proto: 'tcp' | 'tcp6'): TcpEntry[] {
  if (!existsSync(filePath)) {
    return [];
  }
  const content = readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const entries: TcpEntry[] = [];

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) {
      continue;
    }
    const cols = line.split(/\s+/);
    const localCol = cols[1];
    const remCol = cols[2];
    const state = cols[3];
    if (!localCol || !remCol || !state) {
      continue;
    }
    const localSep = localCol.lastIndexOf(':');
    const remSep = remCol.lastIndexOf(':');
    if (localSep <= 0 || remSep <= 0) {
      continue;
    }
    const localIp = normalizeIp(proto, localCol.slice(0, localSep));
    const localPort = Number.parseInt(localCol.slice(localSep + 1), 16);
    const remIp = normalizeIp(proto, remCol.slice(0, remSep));
    const remPort = Number.parseInt(remCol.slice(remSep + 1), 16);
    if (!Number.isInteger(localPort) || !Number.isInteger(remPort)) {
      continue;
    }
    const localEndpoint = `${localIp}:${localPort}`;
    const tupleKey = `${proto}:${localEndpoint}->${remIp}:${remPort}`;
    entries.push({
      proto,
      localIp,
      localPort,
      remIp,
      remPort,
      state,
      tupleKey,
      localEndpoint,
    });
  }

  return entries;
}

function readAllTcpEntries(): TcpEntry[] {
  return [
    ...parseProcNetTcpFile(PROC_NET_TCP, 'tcp'),
    ...parseProcNetTcpFile(PROC_NET_TCP6, 'tcp6'),
  ];
}

function isLoopbackOrWildcardIp(ip: string): boolean {
  return (
    ip === '127.0.0.1' ||
    ip === '0.0.0.0' ||
    ip === '::1' ||
    ip === '::' ||
    ip === '::ffff:127.0.0.1' ||
    ip === '::ffff:0.0.0.0'
  );
}

function resolveCommandArgs(rawArgs: readonly string[]): {
  readonly intervalMs: number;
  readonly json: boolean;
  readonly command: readonly string[];
} {
  const dashDashIndex = rawArgs.indexOf('--');
  const ownArgs = dashDashIndex === -1 ? rawArgs : rawArgs.slice(0, dashDashIndex);
  const trailingCmd = dashDashIndex === -1 ? [] : rawArgs.slice(dashDashIndex + 1);

  const { values, positionals } = parseArgs({
    args: [...ownArgs],
    options: {
      interval: { type: 'string', short: 'i' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  if (values.help) {
    console.log(
      [
        '用法: npx tsx scripts/measure-test-ports.ts [选项] [-- <命令...>]',
        '',
        '选项:',
        '  -i, --interval <ms>  采样 /proc/net/tcp 的间隔毫秒数（默认 15）',
        '  --json               额外输出一行 JSON 格式摘要',
        '  -h, --help           显示此帮助信息',
        '',
        '示例:',
        '  npx tsx scripts/measure-test-ports.ts',
        '  npx tsx scripts/measure-test-ports.ts -- npx vitest run test/qqbot-e2e.test.ts',
      ].join('\n'),
    );
    process.exit(0);
  }

  const intervalMs = values.interval !== undefined ? Number(values.interval) : 15;
  if (!Number.isFinite(intervalMs) || intervalMs < 1) {
    throw new Error(`无效的采样间隔 --interval=${values.interval}`);
  }

  const command =
    trailingCmd.length > 0 ? trailingCmd : positionals.length > 0 ? positionals : ['npm', 'test'];

  return {
    intervalMs,
    json: Boolean(values.json),
    command,
  };
}

async function main(): Promise<number> {
  const { intervalMs, json, command } = resolveCommandArgs(process.argv.slice(2));

  if (process.platform !== 'linux' || !existsSync(PROC_NET_TCP)) {
    console.error(
      `[measure-test-ports] 当前平台 (${process.platform}) 不支持直接读取 ${PROC_NET_TCP}。` +
        ' 本脚本仅在 Linux / WSL2 上采样 /proc/net/tcp；在 macOS/Windows 上请使用 lsof -iTCP、netstat -an 或 Get-NetTCPConnection 测量。',
    );
    return 1;
  }

  const ephemeralRange = readEphemeralRange();

  const baselineEntries = readAllTcpEntries();
  const baselineTuples = new Set(baselineEntries.map((e) => e.tupleKey));
  const baselineActivePorts = new Set(
    baselineEntries.filter((e) => e.state !== '06').map((e) => e.localPort),
  );
  const baselineTimeWaitPorts = new Set(
    baselineEntries.filter((e) => e.state === '06').map((e) => e.localPort),
  );
  const baselineTimeWaitTuples = new Set(
    baselineEntries.filter((e) => e.state === '06').map((e) => e.tupleKey),
  );

  const uniqueNewLocalPorts = new Set<number>();
  const uniqueNewListenPorts = new Set<number>();
  const uniqueNewTimeWaitPorts = new Set<number>();
  const uniqueNewTuples = new Set<string>();
  const uniqueNewTimeWaitTuples = new Set<string>();
  let sampleCount = 0;
  let peakTotalEphemeralSockets = 0;
  let peakTimeWaitTuples = baselineTimeWaitTuples.size;

  const sampleNow = (): void => {
    sampleCount += 1;
    const entries = readAllTcpEntries();
    let ephemeralSocketsNow = 0;
    let timeWaitNow = 0;

    for (const entry of entries) {
      if (entry.state === '06') {
        timeWaitNow += 1;
      }
      if (
        entry.localPort >= ephemeralRange.min &&
        entry.localPort <= ephemeralRange.max &&
        isLoopbackOrWildcardIp(entry.localIp)
      ) {
        ephemeralSocketsNow += 1;
      }

      if (baselineTuples.has(entry.tupleKey)) {
        continue;
      }
      if (!isLoopbackOrWildcardIp(entry.localIp)) {
        continue;
      }
      if (baselineActivePorts.has(entry.localPort)) {
        continue;
      }

      uniqueNewTuples.add(entry.tupleKey);
      uniqueNewLocalPorts.add(entry.localPort);
      if (entry.state === '0A') {
        uniqueNewListenPorts.add(entry.localPort);
      }
      if (entry.state === '06') {
        uniqueNewTimeWaitPorts.add(entry.localPort);
        uniqueNewTimeWaitTuples.add(entry.tupleKey);
      }
    }

    if (ephemeralSocketsNow > peakTotalEphemeralSockets) {
      peakTotalEphemeralSockets = ephemeralSocketsNow;
    }
    if (timeWaitNow > peakTimeWaitTuples) {
      peakTimeWaitTuples = timeWaitNow;
    }
  };

  const [cmdBin, ...cmdArgs] = command;
  if (!cmdBin) {
    throw new Error('缺少待执行的测试命令');
  }

  const startedAtMs = Date.now();
  const child = spawn(cmdBin, cmdArgs, {
    stdio: 'inherit',
    env: process.env,
    cwd: path.resolve(process.cwd()),
  });

  const timer = setInterval(sampleNow, intervalMs);
  sampleNow();

  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', (err) => {
      reject(err);
    });
    child.once('close', (code, signal) => {
      if (code !== null) {
        resolve(code);
      } else {
        console.error(`[measure-test-ports] 子进程被信号终止: ${signal ?? 'unknown'}`);
        resolve(1);
      }
    });
  }).finally(() => {
    clearInterval(timer);
  });

  sampleNow();
  const durationMs = Date.now() - startedAtMs;
  const postEntries = readAllTcpEntries();
  const postTimeWaitTuples = postEntries.filter((e) => e.state === '06').length;

  const rangeSize = ephemeralRange.max - ephemeralRange.min + 1;
  const summary = {
    command: command.join(' '),
    exitCode,
    durationMs,
    sampleIntervalMs: intervalMs,
    sampleCount,
    ephemeralRange: `${ephemeralRange.min}..${ephemeralRange.max} (${rangeSize})`,
    baselineTimeWaitTuples: baselineTimeWaitTuples.size,
    baselineTimeWaitPorts: baselineTimeWaitPorts.size,
    uniqueNewLocalPorts: uniqueNewLocalPorts.size,
    uniqueNewListenPorts: uniqueNewListenPorts.size,
    uniqueNewTimeWaitPorts: uniqueNewTimeWaitPorts.size,
    uniqueNewTuples: uniqueNewTuples.size,
    uniqueNewTimeWaitTuples: uniqueNewTimeWaitTuples.size,
    postTimeWaitTuples,
    peakTimeWaitTuples,
    peakTotalEphemeralSockets,
  };

  console.log('\n[measure-test-ports] 本地 TCP 端口测量结果:');
  console.log(`  命令: ${summary.command} (exit=${summary.exitCode}, ${summary.durationMs}ms)`);
  console.log(`  主机临时端口范围: ${summary.ephemeralRange} (来源: ${ephemeralRange.source})`);
  console.log(`  采样次数: ${summary.sampleCount} (间隔 ${summary.sampleIntervalMs}ms)`);
  console.log(
    `  运行前基线 TIME_WAIT: ${summary.baselineTimeWaitTuples} 条 (${summary.baselineTimeWaitPorts} 个唯一本地端口)`,
  );
  console.log(
    `  本次唯一新增本地端口: ${summary.uniqueNewLocalPorts} 个 (其中 LISTEN 服务端端口: ${summary.uniqueNewListenPorts} 个, TIME_WAIT 端口: ${summary.uniqueNewTimeWaitPorts} 个)`,
  );
  console.log(
    `  本次唯一新增 TCP 元组: ${summary.uniqueNewTuples} 条 (其中 TIME_WAIT 元组: ${summary.uniqueNewTimeWaitTuples} 条)`,
  );
  console.log(
    `  运行后 TIME_WAIT 总数: ${summary.postTimeWaitTuples} 条 (峰值: ${summary.peakTimeWaitTuples} 条; 峰值临时端口槽位: ${summary.peakTotalEphemeralSockets}/${rangeSize})`,
  );

  if (json) {
    console.log(`MEASURE_JSON=${JSON.stringify(summary)}`);
  }

  return exitCode;
}

const exitCode = await main();
if (exitCode !== 0) {
  process.exitCode = exitCode;
}
