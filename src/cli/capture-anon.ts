import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CaptureAnonymizer,
  anonymizeCaptureFile,
  loadAnonymizerMapping,
  scanCaptureContentForLeaks,
  type AnonymizeFileResult,
  type LeakScanOptions,
} from '../capture/index.js';
import { expandHomePath } from '../config/index.js';

export interface CaptureAnonCommandOptions {
  readonly inputPath?: string;
  readonly outDir?: string;
  readonly keepMapPath?: string;
  readonly skipBadLines?: boolean;
  readonly allowNumericKeys?: readonly string[];
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly repoRootOverride?: string;
  readonly scanOptions?: LeakScanOptions;
  /** Test hook invoked after writing anonymized output and before self-check leak scan. */
  readonly onBeforeSelfCheck?: (outputPaths: readonly string[]) => Promise<void> | void;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
}

function isPathInside(
  targetPath: string,
  containerDir: string,
  platform: NodeJS.Platform,
): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolvedTarget = pathImpl.resolve(targetPath);
  const resolvedContainer = pathImpl.resolve(containerDir);
  const rel = pathImpl.relative(
    platform === 'win32' ? resolvedContainer.toLowerCase() : resolvedContainer,
    platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget,
  );
  return rel === '' || (!rel.startsWith('..') && !pathImpl.isAbsolute(rel));
}

export function findRepositoryRoot(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  while (true) {
    if (existsSync(path.join(current, '.git')) || existsSync(path.join(current, 'package.json'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function deriveAnonOutputFileName(inputFilePath: string): string {
  const base = path.basename(inputFilePath);
  if (base.toLowerCase().endsWith('.anon.jsonl')) {
    return base;
  }
  if (base.toLowerCase().endsWith('.jsonl')) {
    return `${base.slice(0, -'.jsonl'.length)}.anon.jsonl`;
  }
  return `${base}.anon.jsonl`;
}

export async function runCaptureAnonCommand(
  options: CaptureAnonCommandOptions = {},
): Promise<number> {
  const info =
    options.info ??
    ((line: string) => {
      console.log(line);
    });
  const errorOut =
    options.errorOut ??
    ((line: string) => {
      console.error(line);
    });
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;

  if (options.inputPath === undefined || options.inputPath.trim().length === 0) {
    errorOut(
      '[capture-anon] 缺少必填参数 <抓取文件>（例如：ir1s capture-anon raw.jsonl --out test/fixtures/onebot11）',
    );
    return 1;
  }
  if (options.outDir === undefined || options.outDir.trim().length === 0) {
    errorOut('[capture-anon] 缺少必填参数 --out <目录>');
    return 1;
  }
  if (options.keepMapPath !== undefined && options.keepMapPath.trim().length === 0) {
    errorOut('[capture-anon] 无效的 --keep-map 参数：路径不能为空');
    return 1;
  }

  const resolvedInput = path.resolve(
    cwd,
    expandHomePath(options.inputPath.trim(), platform, options.homeDir),
  );
  const resolvedOutDir = path.resolve(
    cwd,
    expandHomePath(options.outDir.trim(), platform, options.homeDir),
  );

  let resolvedKeepMap: string | undefined;
  if (options.keepMapPath !== undefined) {
    resolvedKeepMap = path.resolve(
      cwd,
      expandHomePath(options.keepMapPath.trim(), platform, options.homeDir),
    );
    const repoRoot = options.repoRootOverride ?? findRepositoryRoot(cwd) ?? cwd;
    if (isPathInside(resolvedKeepMap, repoRoot, platform)) {
      errorOut(
        `[capture-anon] 安全拒绝：--keep-map 路径 (${resolvedKeepMap}) 位于仓库目录 (${repoRoot}) 内，映射表只能保存到仓库外路径`,
      );
      return 1;
    }
  }

  let inputStats;
  try {
    inputStats = await stat(resolvedInput);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[capture-anon] 无法读取输入路径 "${resolvedInput}": ${msg}`);
    return 1;
  }

  const inputFiles: string[] = [];
  if (inputStats.isFile()) {
    inputFiles.push(resolvedInput);
  } else if (inputStats.isDirectory()) {
    const entries = await readdir(resolvedInput, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
        inputFiles.push(path.join(resolvedInput, entry.name));
      }
    }
    if (inputFiles.length === 0) {
      errorOut(`[capture-anon] 输入目录中未找到 .jsonl 抓取文件: ${resolvedInput}`);
      return 1;
    }
  } else {
    errorOut(`[capture-anon] 输入路径既不是文件也不是目录: ${resolvedInput}`);
    return 1;
  }

  const allowNumericKeys = [
    ...(options.allowNumericKeys ?? []),
    ...(options.scanOptions?.allowNumericKeys ?? []),
  ]
    .map((k) => k.trim())
    .filter((k) => k.length > 0);

  const existingMap =
    resolvedKeepMap !== undefined ? await loadAnonymizerMapping(resolvedKeepMap) : undefined;
  const anonymizer = new CaptureAnonymizer({
    ...(existingMap !== undefined ? { initialState: existingMap } : {}),
    allowNumericKeys,
  });

  const results: AnonymizeFileResult[] = [];
  try {
    for (const inputFile of inputFiles) {
      const outputFile = path.join(resolvedOutDir, deriveAnonOutputFileName(inputFile));
      if (path.resolve(outputFile) === path.resolve(inputFile)) {
        errorOut(`[capture-anon] 输出路径不能覆盖输入文件: ${outputFile}`);
        return 1;
      }
      const res = await anonymizeCaptureFile({
        inputPath: inputFile,
        outputPath: outputFile,
        anonymizer,
        ...(options.skipBadLines !== undefined ? { skipBadLines: options.skipBadLines } : {}),
      });
      results.push(res);
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[capture-anon] 匿名化失败: ${msg}`);
    return 1;
  }

  const outputPaths = results.map((r) => r.outputPath);
  if (options.onBeforeSelfCheck) {
    await options.onBeforeSelfCheck(outputPaths);
  }

  // Mandatory self-check leak scan on every generated output file.
  const combinedForbidden = [
    ...(options.scanOptions?.forbiddenLiterals ?? []),
    ...anonymizer.getForbiddenOriginals(),
  ];
  const allFindings = [];
  for (const outPath of outputPaths) {
    const content = await readFile(outPath, 'utf8');
    const findings = scanCaptureContentForLeaks(content, outPath, {
      ...options.scanOptions,
      forbiddenLiterals: combinedForbidden,
      allowNumericKeys,
    });
    allFindings.push(...findings);
  }

  if (allFindings.length > 0) {
    for (const outPath of outputPaths) {
      await rm(outPath, { force: true }).catch(() => undefined);
    }
    errorOut(
      `[capture-anon] 自检失败！检测到 ${allFindings.length} 处疑似敏感信息泄漏，已清除输出文件：`,
    );
    for (const finding of allFindings.slice(0, 20)) {
      errorOut(
        `  - ${path.basename(finding.filePath)}:${finding.line} [${finding.category}] ${finding.fieldPath}: ${finding.message}`,
      );
    }
    return 1;
  }

  if (resolvedKeepMap !== undefined) {
    await mkdir(path.dirname(resolvedKeepMap), { recursive: true });
    await writeFile(
      resolvedKeepMap,
      `${JSON.stringify(anonymizer.exportMapping(), null, 2)}\n`,
      'utf8',
    );
    info(`[capture-anon] 映射表已保存到仓库外路径: ${resolvedKeepMap}`);
  }

  const totalRecords = results.reduce((sum, r) => sum + r.recordCount, 0);
  const totalSkippedBad = results.reduce((sum, r) => sum + r.skippedBadLines, 0);
  const badLineSuffix = totalSkippedBad > 0 ? ` | 跳过坏行=${totalSkippedBad}` : '';
  info(
    `[capture-anon] 匿名化完成并已通过泄露自检 | 输入文件=${results.length} | 记录数=${totalRecords}${badLineSuffix} | 输出目录=${resolvedOutDir} | 映射表落盘=${resolvedKeepMap !== undefined ? '是' : '否'}`,
  );
  return 0;
}
