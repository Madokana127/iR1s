import { parseArgs } from 'node:util';
import { APP_NAME, APP_SLUG } from '../config/index.js';
import { runAdminCliCommand } from './admin.js';
import { runCaptureAnonCommand } from './capture-anon.js';
import { runDbCommand } from './db.js';
import { runGroupsCommand } from './groups.js';
import { runCaptureCommand } from './capture.js';
import { formatFullDoctorReport, runDoctor } from './doctor.js';
import { runExtCommand } from './ext.js';
import { runInitBotCommand } from './init-bot.js';
import { runMemoryCommand } from './memory.js';
import { readPackageVersion } from './package-meta.js';
import { runQqbotProbeCommand } from './qqbot-probe.js';
import { runBotCommand } from './run.js';
import { runSetSecretCommand, type TtyLikeInputStream } from './set-secret.js';
import { normalizeCliBotName, runSimDemo, runSimLlm } from './sim.js';
import { runStickersCommand } from './stickers.js';

export { readPackageMetadata, readPackageVersion, type PackageMetadata } from './package-meta.js';

export interface CliIo {
  stdout: (message: string) => void;
  stderr: (message: string) => void;
  stdin?: TtyLikeInputStream;
  promptWrite?: (chunk: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (message: string) => {
    console.log(message);
  },
  stderr: (message: string) => {
    console.error(message);
  },
};

export function formatHelpText(): string {
  return [
    `${APP_NAME} - QQ 群聊 LLM 机器人 CLI`,
    '',
    '用法:',
    `  ${APP_SLUG} [选项] [子命令]`,
    '',
    '子命令:',
    '  doctor        检查运行环境、配置文件、dataDir 权限、qqbot 凭证与权限、人设、预算、管理员与 LLM 连通性',
    '  run           启动完整机器人运行时（默认 sim 适配器，支持 qqbot 与 Ctrl+C 优雅停止）',
    '  init-bot      初始化独立 bot 目录骨架（config.yaml、persona.md、extensions.yaml、data/、secrets/）',
    '  set-secret    跨平台隐藏输入并安全写入密钥文件（默认 ~/.config/ir1s/<名字> 或 <bot>/secrets/<名字>）',
    '  sim           启动模拟群聊终端（默认演示回显；加 --llm 接入完整对话内核与模型）',
    '  capture       只读连接 OneBot 11 正向 WebSocket（LLBot）抓取原始事件样本到 JSONL',
    '  capture-anon  对原始抓取 JSONL 文件进行匿名化与泄露自检，输出可入库测试夹具',
    '  qqbot-probe   只读连接官方 QQ Bot 网关，记录全量原始帧并输出事件与字段统计摘要',
    '  stickers      管理本地表情包库：stickers list | stickers remove <哈希前缀>',
    '  ext           管理独立 bot 扩展配置与确认记录：ext list | show <id> | approve <id> [--yes] | revoke <id>（均需 --bot）',
    '  db            离线只读统计或清理旧消息（需先停止 bot）：db preview --db <已有文件> --days <正整数>；db prune 参数相同并需终端输入 DELETE <六位数字> 确认',
    '  groups        离线查看群状态或显式恢复单个 qqbot 遗留 removed（不读配置、不联网）：groups status --db <已有文件>；groups recover --db <已有文件> --group <精确选择器> [--dry-run | --confirm]',
    '  memory        查看或清空群记忆：memory show --bot <目录> [--group <群ID>] [--platform <sim|onebot11|qqbot>] | memory forget --bot <目录> --group <群ID> [--user <用户ID>] [--yes]',
    '  admin         管理一次性管理员绑定令牌与动态管理员（无需停 bot）：admin token [--ttl <秒>] | admin list | admin revoke (--user <[platform:]userId> | --all)',
    '',
    '选项:',
    '  -h, --help            显示帮助信息',
    '  -v, --version         显示版本号',
    '  -c, --config <path>   [doctor | run | sim --llm | stickers | admin] 指定配置文件路径（不能与 --bot 同用）',
    '      --bot <dir>       [doctor | run | stickers | set-secret | ext | memory | admin] 指定独立 bot 目录（进程只读该目录，默认数据目录 <dir>/data）',
    '      --force           [set-secret] 覆盖已存在的密钥文件（非交互管道模式必须显式指定）',
    '      --yes             [ext approve | memory forget] 非交互模式下跳过二次确认直接写入',
    '      --online          [doctor] 允许对 qqbot 执行一次只读 getAppAccessToken 连通性检查（默认不联网）',
    '      --vision          [doctor] 使用程序生成的合成图按分类关/开各调用一次视觉槽位，输出截断与解析诊断',
    '      --show-output     [doctor --vision] 额外打印合成图视觉探测的模型原始输出',
    '  -a, --adapter <kind>  [run] 指定适配器类型：sim（默认）| qqbot',
    '  -s, --script <path>   [sim] 从 JSONL 剧本文件回放消息',
    '  -i, --interval <ms>   [sim] 剧本回放默认消息间隔（毫秒，默认 500）',
    '  -g, --group <id>      [sim | run | memory] 群号（sim 默认 sim-group-1；memory show 用作过滤，forget 必填）',
    '      --bot-name <name> [sim] 指定模拟群中的机器人显示名（仅改显示名，不改人设名）',
    '      --llm             [sim] 启用完整 M1 对话内核并调用配置的大模型',
    '      --verbose         [sim --llm | run] 打印门控决定、候选回复与脱敏入站摘要（含隐私提醒；默认截断正文与缩写 openid）',
    '      --show-content    [sim --llm | run] 需配合 --verbose 使用，关闭入站脱敏并在日志输出完整正文与完整 openid（高隐私风险）',
    '      --platform <kind>        [memory] 记忆平台：sim | onebot11 | qqbot（memory forget 省略时取配置的 adapter）',
    '      --user <id>              [memory forget] 只删除该成员的备注并登记退出（省略则清空整群记忆）',
    '      --ws <url>               [capture] OneBot 11 正向 WebSocket 地址（ws:// 或 wss://）',
    '      --token-env <var>        [capture] 从指定环境变量读取连接令牌（绝不进日志；与 --token-file 互斥）',
    '      --token-file <path>      [capture] 从本地文件读取连接令牌（去掉首尾空白；Windows 建议放在个人用户目录）',
    '      --token-mode <m>         [capture] 令牌传递方式：header（默认）| query | both',
    '      --token-query <p> [capture] query 模式参数名（默认 access_token）',
    '      --out <dir>              [capture | capture-anon | qqbot-probe] 输出目录',
    '      --max-bytes <n>          [capture] 单个 JSONL 文件滚动大小上限（字节，默认 10485760）',
    '      --max-total-bytes <n>    [capture] 单次采集会话总字节上限（默认 104857600）',
    '      --max-frame-bytes <n>    [capture] 单帧最大字节上限（默认 8388608，超出截断占位）',
    '      --keep-map <path>        [capture-anon] 可选将映射表保存到仓库外路径（默认不落盘）',
    '      --skip-bad-lines         [capture-anon] 跳过半行或损坏 JSON 行并统计数量（默认关闭）',
    '      --allow-numeric-key <k>  [capture-anon] 放行指定非敏感数字键名（可重复传入或逗号分隔）',
    '      --app-id <id>            [qqbot-probe] 官方 QQ Bot 的 AppID',
    '      --secret-file <path>     [qqbot-probe] 从本地文件读取 AppSecret（与 --secret-env 互斥）',
    '      --secret-env <var>       [qqbot-probe] 从环境变量读取 AppSecret（绝不进日志；与 --secret-file 互斥）',
    '      --duration <sec>         [qqbot-probe] 可选运行时长（秒），到期后自动停止并输出统计摘要',
    '      --list-groups            [qqbot-probe] 结束时额外打印见到的 group_openid 列表（默认关闭，仅用于填白名单）',
    '',
    '示例 (写入密钥):',
    `  ${APP_SLUG} set-secret qqbot.secret`,
    `  ${APP_SLUG} set-secret qqbot.secret --bot ./bots/bot-a`,
    '',
    'set-secret 退出码:',
    '  0  成功写入且权限/ACL 已收紧',
    '  1  参数或名字校验失败、输入超限/含内部换行、取消操作或写入失败（未写入目标文件）',
    '  2  Windows 下密钥已写入，但 ACL 收紧失败（已输出严重警告与手动 icacls 命令，请立即手动执行）',
    '',
    'sim 输入标记:',
    '  [uid:ID] 昵称: 正文   显式指定稳定 userId（管理员指令必须显式指定 userId）',
    '  昵称: 正文            指定发言昵称（省略则默认为“群友”，userId 带 sim-nick: 前缀）',
    '  @bot / @机器人        结构化 @ 机器人（也可使用 @人设名）',
    '  [reply:#编号]         引用指定编号的历史消息（如 [reply:#1]）',
    '  [img:路径]            附带图片路径或 URL',
    '  [sticker:路径]        附带表情包路径或 URL',
    '  /mute /unmute /usage /activity   管理员指令（需在配置 admin.users 中登记，sim 需带 [uid:ID]）',
    '  /mngr <token>                    群内绑定管理员：先在终端运行 ir1s admin token 生成一次性令牌',
    '',
    'memory show 输出说明:',
    '  显示记忆配置与逐群摘要/成员备注/已退出成员数；摘要与备注来自群聊，打印前会剥离 ANSI 与控件字符。',
    '  memory show 只读无锁，可在 bot 运行时使用；memory forget 需要先停止 bot。',
  ].join('\n');
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  if (argv[0] === 'admin') {
    return runAdminCliCommand(argv.slice(1), io);
  }
  if (argv[0] === 'db') {
    return runDbCommand(argv.slice(1), io);
  }
  if (argv[0] === 'groups') {
    return runGroupsCommand(argv.slice(1), io);
  }

  let values: {
    help?: boolean;
    version?: boolean;
    config?: string;
    bot?: string;
    online?: boolean;
    vision?: boolean;
    'show-output'?: boolean;
    adapter?: string;
    script?: string;
    interval?: string;
    group?: string;
    'bot-name'?: string;
    llm?: boolean;
    verbose?: boolean;
    'show-content'?: boolean;
    ws?: string;
    'token-env'?: string;
    'token-file'?: string;
    'token-mode'?: string;
    'token-query'?: string;
    out?: string;
    'max-bytes'?: string;
    'max-total-bytes'?: string;
    'max-frame-bytes'?: string;
    'keep-map'?: string;
    'skip-bad-lines'?: boolean;
    'allow-numeric-key'?: string[];
    'app-id'?: string;
    'secret-file'?: string;
    'secret-env'?: string;
    duration?: string;
    'list-groups'?: boolean;
    force?: boolean;
    yes?: boolean;
    platform?: string;
    user?: string;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        config: { type: 'string', short: 'c' },
        bot: { type: 'string' },
        online: { type: 'boolean' },
        vision: { type: 'boolean' },
        'show-output': { type: 'boolean' },
        adapter: { type: 'string', short: 'a' },
        script: { type: 'string', short: 's' },
        interval: { type: 'string', short: 'i' },
        group: { type: 'string', short: 'g' },
        'bot-name': { type: 'string' },
        llm: { type: 'boolean' },
        verbose: { type: 'boolean' },
        'show-content': { type: 'boolean' },
        ws: { type: 'string' },
        'token-env': { type: 'string' },
        'token-file': { type: 'string' },
        'token-mode': { type: 'string' },
        'token-query': { type: 'string' },
        out: { type: 'string' },
        'max-bytes': { type: 'string' },
        'max-total-bytes': { type: 'string' },
        'max-frame-bytes': { type: 'string' },
        'keep-map': { type: 'string' },
        'skip-bad-lines': { type: 'boolean' },
        'allow-numeric-key': { type: 'string', multiple: true },
        'app-id': { type: 'string' },
        'secret-file': { type: 'string' },
        'secret-env': { type: 'string' },
        duration: { type: 'string' },
        'list-groups': { type: 'boolean' },
        force: { type: 'boolean' },
        yes: { type: 'boolean' },
        platform: { type: 'string' },
        user: { type: 'string' },
      },
      allowPositionals: true,
      strict: true,
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`参数错误: ${message}`);
    io.stderr('');
    io.stderr(formatHelpText());
    return 1;
  }

  if (values.help) {
    io.stdout(formatHelpText());
    return 0;
  }

  if (values.version) {
    io.stdout(`${APP_NAME} v${readPackageVersion()}`);
    return 0;
  }

  if (values.group !== undefined && values.group.trim().length === 0) {
    io.stderr('无效的 --group 参数：群号不能为空');
    return 1;
  }

  let normalizedBotName: string | undefined;
  if (values['bot-name'] !== undefined) {
    const botNameCheck = normalizeCliBotName(values['bot-name']);
    if (!botNameCheck.ok) {
      io.stderr(botNameCheck.error);
      return 1;
    }
    normalizedBotName = botNameCheck.value;
  }

  if (values.bot !== undefined && values.bot.trim().length === 0) {
    io.stderr('无效的 --bot 参数：bot 目录不能为空');
    return 1;
  }

  if (values.bot !== undefined && values.config !== undefined) {
    io.stderr('--bot 与 --config (-c) 不能同时指定');
    return 1;
  }

  const [command, ...rest] = positionals;

  if (command === undefined) {
    io.stdout(formatHelpText());
    return 0;
  }

  if (command !== 'memory') {
    if (values.platform !== undefined) {
      io.stderr('--platform 仅用于 memory 子命令');
      return 1;
    }
    if (values.user !== undefined) {
      io.stderr('--user 仅用于 memory forget 子命令');
      return 1;
    }
  }

  const hasProbeFlags =
    values['app-id'] !== undefined ||
    values['secret-file'] !== undefined ||
    values['secret-env'] !== undefined ||
    values.duration !== undefined ||
    values['list-groups'] === true;

  const hasCaptureFlags =
    values.ws !== undefined ||
    values['token-env'] !== undefined ||
    values['token-file'] !== undefined ||
    values['token-mode'] !== undefined ||
    values['token-query'] !== undefined ||
    values.out !== undefined ||
    values['max-bytes'] !== undefined ||
    values['max-total-bytes'] !== undefined ||
    values['max-frame-bytes'] !== undefined ||
    values['keep-map'] !== undefined ||
    values['skip-bad-lines'] === true ||
    (values['allow-numeric-key'] !== undefined && values['allow-numeric-key'].length > 0);

  if (command === 'doctor') {
    if (
      values.script !== undefined ||
      values.interval !== undefined ||
      values.group !== undefined ||
      values['bot-name'] !== undefined ||
      values.adapter !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.force === true ||
      values.yes === true ||
      hasCaptureFlags ||
      hasProbeFlags
    ) {
      io.stderr(
        'doctor 子命令不支持 --script / --interval / --group / --bot-name / --adapter / --llm / --verbose / --show-content / --force / --yes / capture / qqbot-probe 相关选项',
      );
      return 1;
    }

    if (rest.length > 0) {
      io.stderr(`doctor 子命令不接受多余参数: ${rest.join(' ')}`);
      return 1;
    }

    if (values['show-output'] === true && values.vision !== true) {
      io.stderr('doctor 子命令使用 --show-output 必须同时传入 --vision');
      return 1;
    }

    const report = await runDoctor({
      ...(values.config !== undefined ? { configPath: values.config } : {}),
      ...(values.bot !== undefined ? { botDir: values.bot } : {}),
      ...(values.online === true ? { online: true } : {}),
      ...(values.vision === true ? { vision: true } : {}),
      ...(values['show-output'] === true ? { showOutput: true } : {}),
    });
    io.stdout(formatFullDoctorReport(report));
    return report.ok ? 0 : 1;
  }

  if (command === 'run') {
    if (
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.force === true ||
      values.yes === true ||
      hasCaptureFlags ||
      hasProbeFlags
    ) {
      io.stderr(
        'run 子命令不支持 --online / --script / --interval / --bot-name / --llm / --force / --yes / capture / qqbot-probe 相关选项',
      );
      return 1;
    }
    if (rest.length > 0) {
      io.stderr(`run 子命令不接受多余参数: ${rest.join(' ')}`);
      return 1;
    }

    if (values['show-content'] === true && values.verbose !== true) {
      io.stderr('run 子命令使用 --show-content 必须同时传入 --verbose');
      return 1;
    }

    return await runBotCommand({
      ...(values.config !== undefined ? { configPath: values.config } : {}),
      ...(values.bot !== undefined ? { botDir: values.bot } : {}),
      ...(values.adapter !== undefined ? { adapterKind: values.adapter } : {}),
      ...(values.group !== undefined ? { groupId: values.group } : {}),
      ...(values.verbose !== undefined ? { verbose: values.verbose } : {}),
      ...(values['show-content'] !== undefined ? { showContent: values['show-content'] } : {}),
      output: io.stdout,
      info: io.stdout,
      errorOut: io.stderr,
    });
  }

  if (command === 'init-bot') {
    if (
      values.config !== undefined ||
      values.bot !== undefined ||
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.adapter !== undefined ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values.group !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.force === true ||
      values.yes === true ||
      hasCaptureFlags ||
      hasProbeFlags
    ) {
      io.stderr('init-bot 子命令不接受其它选项，仅接收 <目录> 参数');
      return 1;
    }
    if (rest.length > 1) {
      io.stderr(`init-bot 子命令只接受一个目录参数，收到多余参数: ${rest.slice(1).join(' ')}`);
      return 1;
    }

    return await runInitBotCommand({
      ...(rest[0] !== undefined ? { botDir: rest[0] } : {}),
      info: io.stdout,
      errorOut: io.stderr,
    });
  }

  if (command === 'set-secret') {
    if (
      values.config !== undefined ||
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.adapter !== undefined ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values.group !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.yes === true ||
      hasCaptureFlags ||
      hasProbeFlags
    ) {
      io.stderr('set-secret 子命令仅支持 <名字>、--bot 与 --force 选项');
      return 1;
    }
    if (rest.length !== 1) {
      io.stderr(`用法: ${APP_SLUG} set-secret <名字> [--bot <目录>] [--force]`);
      return 1;
    }

    return await runSetSecretCommand({
      ...(rest[0] !== undefined ? { name: rest[0] } : {}),
      ...(values.bot !== undefined ? { botDir: values.bot } : {}),
      ...(values.force === true ? { force: true } : {}),
      ...(io.stdin !== undefined ? { input: io.stdin } : {}),
      ...(io.promptWrite !== undefined
        ? { promptWrite: io.promptWrite }
        : io === DEFAULT_IO
          ? { promptWrite: (chunk: string) => process.stdout.write(chunk) }
          : {}),
      info: io.stdout,
      errorOut: io.stderr,
    });
  }

  if (command === 'sim') {
    if (
      values.adapter !== undefined ||
      values.bot !== undefined ||
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.force === true ||
      values.yes === true ||
      hasCaptureFlags ||
      hasProbeFlags
    ) {
      io.stderr(
        'sim 子命令不支持 --adapter / --bot / --force / --yes / capture / qqbot-probe 相关选项',
      );
      return 1;
    }

    if (values.llm !== true && values.config !== undefined) {
      io.stderr('sim 子命令不带 --llm 时不支持 --config 选项');
      return 1;
    }

    if (values.llm !== true && (values.verbose === true || values['show-content'] === true)) {
      io.stderr('sim 子命令仅在配合 --llm 时支持 --verbose / --show-content 选项');
      return 1;
    }
    if (values['show-content'] === true && values.verbose !== true) {
      io.stderr('sim 子命令使用 --show-content 必须同时传入 --verbose');
      return 1;
    }

    if (rest.length > 0) {
      io.stderr(`sim 子命令不接受多余参数: ${rest.join(' ')}`);
      return 1;
    }

    let intervalMs: number | undefined;
    if (values.interval !== undefined) {
      const parsedInterval = Number(values.interval);
      if (!Number.isFinite(parsedInterval) || parsedInterval < 0) {
        io.stderr(`无效的 --interval 参数: ${values.interval}（需为非负数字）`);
        return 1;
      }
      intervalMs = parsedInterval;
    }

    if (values.llm === true) {
      return await runSimLlm({
        ...(values.config !== undefined ? { configPath: values.config } : {}),
        ...(values.script !== undefined ? { scriptPath: values.script } : {}),
        ...(intervalMs !== undefined ? { intervalMs } : {}),
        ...(values.group !== undefined ? { groupId: values.group } : {}),
        ...(normalizedBotName !== undefined ? { botName: normalizedBotName } : {}),
        ...(values.verbose !== undefined ? { verbose: values.verbose } : {}),
        ...(values['show-content'] !== undefined ? { showContent: values['show-content'] } : {}),
        output: io.stdout,
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    return await runSimDemo({
      ...(values.script !== undefined ? { scriptPath: values.script } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(values.group !== undefined ? { groupId: values.group } : {}),
      ...(normalizedBotName !== undefined ? { botName: normalizedBotName } : {}),
      output: io.stdout,
      info: io.stdout,
    });
  }

  if (command === 'capture') {
    if (
      values.config !== undefined ||
      values.bot !== undefined ||
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.adapter !== undefined ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values.group !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.force === true ||
      values.yes === true ||
      values['keep-map'] !== undefined ||
      values['skip-bad-lines'] === true ||
      (values['allow-numeric-key'] !== undefined && values['allow-numeric-key'].length > 0) ||
      hasProbeFlags
    ) {
      io.stderr(
        'capture 子命令不支持 --config / --bot / --adapter / --script / --interval / --group / --llm / --verbose / --keep-map / --skip-bad-lines / --allow-numeric-key / qqbot-probe 选项',
      );
      return 1;
    }
    if (rest.length > 0) {
      io.stderr(`capture 子命令不接受多余参数: ${rest.join(' ')}`);
      return 1;
    }

    let maxBytes: number | undefined;
    if (values['max-bytes'] !== undefined) {
      const parsedMax = Number(values['max-bytes']);
      if (!Number.isSafeInteger(parsedMax) || parsedMax < 1) {
        io.stderr(`无效的 --max-bytes 参数: ${values['max-bytes']}（需为正整数）`);
        return 1;
      }
      maxBytes = parsedMax;
    }

    let maxTotalBytes: number | undefined;
    if (values['max-total-bytes'] !== undefined) {
      const parsedTotal = Number(values['max-total-bytes']);
      if (!Number.isSafeInteger(parsedTotal) || parsedTotal < 1) {
        io.stderr(`无效的 --max-total-bytes 参数: ${values['max-total-bytes']}（需为正整数）`);
        return 1;
      }
      maxTotalBytes = parsedTotal;
    }

    let maxFrameBytes: number | undefined;
    if (values['max-frame-bytes'] !== undefined) {
      const parsedFrame = Number(values['max-frame-bytes']);
      if (!Number.isSafeInteger(parsedFrame) || parsedFrame < 1) {
        io.stderr(`无效的 --max-frame-bytes 参数: ${values['max-frame-bytes']}（需为正整数）`);
        return 1;
      }
      maxFrameBytes = parsedFrame;
    }

    return await runCaptureCommand({
      ...(values.ws !== undefined ? { wsUrl: values.ws } : {}),
      ...(values['token-env'] !== undefined ? { tokenEnv: values['token-env'] } : {}),
      ...(values['token-file'] !== undefined ? { tokenFile: values['token-file'] } : {}),
      ...(values['token-mode'] !== undefined ? { tokenMode: values['token-mode'] } : {}),
      ...(values['token-query'] !== undefined ? { tokenQueryParam: values['token-query'] } : {}),
      ...(values.out !== undefined ? { outDir: values.out } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      ...(maxFrameBytes !== undefined ? { maxFrameBytes } : {}),
      info: io.stdout,
      errorOut: io.stderr,
    });
  }

  if (command === 'capture-anon') {
    if (
      values.config !== undefined ||
      values.bot !== undefined ||
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.adapter !== undefined ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values.group !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.ws !== undefined ||
      values['token-env'] !== undefined ||
      values['token-file'] !== undefined ||
      values['token-mode'] !== undefined ||
      values['token-query'] !== undefined ||
      values['max-bytes'] !== undefined ||
      values['max-total-bytes'] !== undefined ||
      values['max-frame-bytes'] !== undefined ||
      values.force === true ||
      values.yes === true ||
      hasProbeFlags
    ) {
      io.stderr(
        'capture-anon 子命令仅支持 <抓取文件>、--out、--keep-map、--skip-bad-lines 与 --allow-numeric-key 选项',
      );
      return 1;
    }
    if (rest.length > 1) {
      io.stderr(
        `capture-anon 子命令只接受一个输入路径参数，收到多余参数: ${rest.slice(1).join(' ')}`,
      );
      return 1;
    }

    const allowNumericKeys = (values['allow-numeric-key'] ?? [])
      .flatMap((entry) => entry.split(','))
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    return await runCaptureAnonCommand({
      ...(rest[0] !== undefined ? { inputPath: rest[0] } : {}),
      ...(values.out !== undefined ? { outDir: values.out } : {}),
      ...(values['keep-map'] !== undefined ? { keepMapPath: values['keep-map'] } : {}),
      ...(values['skip-bad-lines'] === true ? { skipBadLines: true } : {}),
      ...(allowNumericKeys.length > 0 ? { allowNumericKeys } : {}),
      info: io.stdout,
      errorOut: io.stderr,
    });
  }

  if (command === 'qqbot-probe') {
    if (
      values.config !== undefined ||
      values.bot !== undefined ||
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.adapter !== undefined ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values.group !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.ws !== undefined ||
      values['token-env'] !== undefined ||
      values['token-file'] !== undefined ||
      values['token-mode'] !== undefined ||
      values['token-query'] !== undefined ||
      values['max-bytes'] !== undefined ||
      values['max-total-bytes'] !== undefined ||
      values['max-frame-bytes'] !== undefined ||
      values['keep-map'] !== undefined ||
      values['skip-bad-lines'] === true ||
      values.force === true ||
      values.yes === true ||
      (values['allow-numeric-key'] !== undefined && values['allow-numeric-key'].length > 0)
    ) {
      io.stderr(
        'qqbot-probe 子命令仅支持 --app-id、--secret-file、--secret-env、--out、--duration 与 --list-groups 选项',
      );
      return 1;
    }
    if (rest.length > 0) {
      io.stderr(`qqbot-probe 子命令不接受多余参数: ${rest.join(' ')}`);
      return 1;
    }

    let durationSeconds: number | undefined;
    if (values.duration !== undefined) {
      const parsedDuration = Number(values.duration);
      if (!Number.isFinite(parsedDuration) || parsedDuration <= 0) {
        io.stderr(`无效的 --duration 参数: ${values.duration}（需为大于 0 的数字）`);
        return 1;
      }
      durationSeconds = parsedDuration;
    }

    return await runQqbotProbeCommand({
      ...(values['app-id'] !== undefined ? { appId: values['app-id'] } : {}),
      ...(values['secret-file'] !== undefined ? { secretFile: values['secret-file'] } : {}),
      ...(values['secret-env'] !== undefined ? { secretEnv: values['secret-env'] } : {}),
      ...(values.out !== undefined ? { outDir: values.out } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(values['list-groups'] === true ? { listGroups: true } : {}),
      info: io.stdout,
      errorOut: io.stderr,
    });
  }

  if (command === 'memory') {
    if (
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.adapter !== undefined ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.force === true ||
      hasCaptureFlags ||
      hasProbeFlags
    ) {
      io.stderr(
        'memory 子命令不支持 --online / --vision / --show-output / --adapter / --script / --interval / --bot-name / --llm / --verbose / --show-content / --force / capture / qqbot-probe 相关选项',
      );
      return 1;
    }

    const [subcommand, ...subRest] = rest;
    if (subcommand === 'show') {
      if (subRest.length > 0) {
        io.stderr(`memory show 不接受多余参数: ${subRest.join(' ')}`);
        return 1;
      }
      return await runMemoryCommand({
        action: 'show',
        ...(values.bot !== undefined ? { botDir: values.bot } : {}),
        ...(values.config !== undefined ? { configPath: values.config } : {}),
        ...(values.group !== undefined ? { groupId: values.group } : {}),
        ...(values.platform !== undefined ? { platform: values.platform } : {}),
        ...(values.user !== undefined ? { user: values.user } : {}),
        ...(values.yes === true ? { yes: true } : {}),
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    if (subcommand === 'forget') {
      if (subRest.length > 0) {
        io.stderr(`memory forget 不接受多余参数: ${subRest.join(' ')}`);
        return 1;
      }
      return await runMemoryCommand({
        action: 'forget',
        ...(values.bot !== undefined ? { botDir: values.bot } : {}),
        ...(values.config !== undefined ? { configPath: values.config } : {}),
        ...(values.group !== undefined ? { groupId: values.group } : {}),
        ...(values.platform !== undefined ? { platform: values.platform } : {}),
        ...(values.user !== undefined ? { user: values.user } : {}),
        ...(values.yes === true ? { yes: true } : {}),
        ...(io.stdin !== undefined ? { input: io.stdin } : {}),
        ...(io.promptWrite !== undefined
          ? { promptWrite: io.promptWrite }
          : io === DEFAULT_IO
            ? { promptWrite: (chunk: string) => process.stdout.write(chunk) }
            : {}),
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    io.stderr(
      `用法: ${APP_SLUG} memory <show | forget> --bot <目录>（show 支持 --group/--platform；forget 需 --group，可加 --user/--yes）`,
    );
    return 1;
  }

  if (command === 'stickers') {
    if (
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.adapter !== undefined ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values.group !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.force === true ||
      values.yes === true ||
      hasCaptureFlags ||
      hasProbeFlags
    ) {
      io.stderr('stickers 子命令仅支持 -c/--config 与 --bot 选项');
      return 1;
    }

    const [subcommand, ...subRest] = rest;
    if (subcommand === 'list') {
      if (subRest.length > 0) {
        io.stderr(`stickers list 不接受多余参数: ${subRest.join(' ')}`);
        return 1;
      }
      return await runStickersCommand({
        action: 'list',
        ...(values.config !== undefined ? { configPath: values.config } : {}),
        ...(values.bot !== undefined ? { botDir: values.bot } : {}),
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    if (subcommand === 'remove') {
      if (subRest.length !== 1 || subRest[0] === undefined || subRest[0].trim().length === 0) {
        io.stderr('用法: ir1s stickers remove <哈希前缀>');
        return 1;
      }
      return await runStickersCommand({
        action: 'remove',
        hashPrefix: subRest[0],
        ...(values.config !== undefined ? { configPath: values.config } : {}),
        ...(values.bot !== undefined ? { botDir: values.bot } : {}),
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    io.stderr('用法: ir1s stickers <list | remove <哈希前缀>>');
    return 1;
  }

  if (command === 'ext') {
    if (
      values.config !== undefined ||
      values.online === true ||
      values.vision === true ||
      values['show-output'] === true ||
      values.adapter !== undefined ||
      values.script !== undefined ||
      values.interval !== undefined ||
      values.group !== undefined ||
      values['bot-name'] !== undefined ||
      values.llm === true ||
      values.verbose === true ||
      values['show-content'] === true ||
      values.force === true ||
      hasCaptureFlags ||
      hasProbeFlags
    ) {
      io.stderr('ext 子命令仅支持 --bot（以及 approve 时的 --yes）选项');
      return 1;
    }

    const [subcommand, ...subRest] = rest;
    if (subcommand === 'list') {
      if (values.yes === true) {
        io.stderr('ext list 不支持 --yes 选项');
        return 1;
      }
      if (subRest.length > 0) {
        io.stderr(`ext list 不接受多余参数: ${subRest.join(' ')}`);
        return 1;
      }
      return await runExtCommand({
        action: 'list',
        ...(values.bot !== undefined ? { botDir: values.bot } : {}),
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    if (subcommand === 'show') {
      if (values.yes === true) {
        io.stderr('ext show 不支持 --yes 选项');
        return 1;
      }
      if (subRest.length !== 1 || subRest[0] === undefined || subRest[0].trim().length === 0) {
        io.stderr(`用法: ${APP_SLUG} ext show <id> --bot <目录>`);
        return 1;
      }
      return await runExtCommand({
        action: 'show',
        id: subRest[0],
        ...(values.bot !== undefined ? { botDir: values.bot } : {}),
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    if (subcommand === 'approve') {
      if (subRest.length !== 1 || subRest[0] === undefined || subRest[0].trim().length === 0) {
        io.stderr(`用法: ${APP_SLUG} ext approve <id> --bot <目录> [--yes]`);
        return 1;
      }
      return await runExtCommand({
        action: 'approve',
        id: subRest[0],
        ...(values.yes === true ? { yes: true } : {}),
        ...(values.bot !== undefined ? { botDir: values.bot } : {}),
        ...(io.stdin !== undefined ? { input: io.stdin } : {}),
        ...(io.promptWrite !== undefined
          ? { promptWrite: io.promptWrite }
          : io === DEFAULT_IO
            ? { promptWrite: (chunk: string) => process.stdout.write(chunk) }
            : {}),
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    if (subcommand === 'revoke') {
      if (values.yes === true) {
        io.stderr('ext revoke 不支持 --yes 选项');
        return 1;
      }
      if (subRest.length !== 1 || subRest[0] === undefined || subRest[0].trim().length === 0) {
        io.stderr(`用法: ${APP_SLUG} ext revoke <id> --bot <目录>`);
        return 1;
      }
      return await runExtCommand({
        action: 'revoke',
        id: subRest[0],
        ...(values.bot !== undefined ? { botDir: values.bot } : {}),
        info: io.stdout,
        errorOut: io.stderr,
      });
    }

    io.stderr(
      `用法: ${APP_SLUG} ext <list | show <id> | approve <id> [--yes] | revoke <id>> --bot <目录>`,
    );
    return 1;
  }

  io.stderr(`未知子命令: ${command}`);
  io.stderr('');
  io.stderr(formatHelpText());
  return 1;
}
