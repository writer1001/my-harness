#!/usr/bin/env node

/**
 * main.ts —— 进程入口：解析 → 配置 → 装配 → 派发
 *
 * 只保留编排决策；装配与执行记账在 app/runtime，两种运行形态（prompt/repl）
 * 的呈现编排在 cli/repl。所有写 stdout/stderr 的动作归 utils/logger 单口。
 */
import { parseArgs } from './cli/parse-args.js';
import { renderHelp } from './cli/help.js';
import { runPreview } from './cli/preview.js';
import { runPrompt, runRepl } from './cli/repl.js';
import { runCacheCommand } from './cli/cache.js';
import { runPrune } from './cli/prune.js';
import { runDoctor } from './cli/doctor.js';
import { runTraceCommand } from './cli/trace.js';
import { startPanel } from './panel/server.js';
import { runBench, reportBenchFailure } from './bench/index.js';
import { loadConfig, CONFIG_FILE_NAME } from './config/loader.js';
import { buildRuntime } from './app/runtime.js';
import { projectRoot } from './utils/project-root.js';
import { writeAnswer, writeError } from './utils/logger.js';

/** 面板的缺省监听端口：--port 未指定时从此端口启动。 */
const DEFAULT_PANEL_PORT = 10101;

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.type === 'help') {
    renderHelp();
    return;
  }
  if (parsed.type === 'error') {
    writeError(`错误：${parsed.message}`);
    writeError('运行 "dsh --help" 查看用法。');
    process.exitCode = 1;
    return;
  }
  if (parsed.type === 'preview') {
    await runPreview(parsed.mode);
    return;
  }
  // bench 形态（平台评测）：配置读取、装配、落盘、结果块全在 src/bench，这里只派发。
  // 能交卷就已在 runBench 里 exit 0；走到 catch 意味着一块都交不出（非零）。
  if (parsed.type === 'bench') {
    try {
      await runBench({
        baseUrl: parsed.baseUrl, key: parsed.key, text: parsed.text,
        ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
        ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
      });
    } catch (error: unknown) {
      reportBenchFailure(error, parsed.key);
      process.exitCode = 1;
    }
    return;
  }
  // panel 族需要 config（traceDir/缓存目录由它定）；监听循环会撑住进程直到 Ctrl+C。
  if (parsed.type === 'panel') {
    let panelConfig;
    try {
      panelConfig = await loadConfig(parsed.configPath);
    } catch (error: unknown) {
      writeError(`配置错误：${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
      return;
    }
    const wantedPort = parsed.port ?? DEFAULT_PANEL_PORT;
    try {
      const handle = await startPanel({
        traceDir: panelConfig.traceDir,
        root: projectRoot(),
        cache: panelConfig.cache,
        config: panelConfig,
        configPath: parsed.configPath ?? CONFIG_FILE_NAME,
      }, wantedPort);
      writeAnswer(`面板已启动：http://127.0.0.1:${handle.port}（Ctrl+C 停止）`);
    } catch (error: unknown) {
      const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
      writeError(code === 'EADDRINUSE' ? `端口 ${wantedPort} 已被占用，用 --port 换一个` : `面板启动失败：${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.type === 'trace') {
    // trace 族只做文件操作，不读配置，也不依赖密钥；目录由 --outputdir 指定。
    await runTraceCommand(parsed);
    return;
  }

  // prune 同 trace 族：纯文件治理不读 config，目录靠 --outputdir；缺省预览，--apply 才删。
  if (parsed.type === 'prune') {
    await runPrune({
      apply: parsed.apply, orphans: parsed.orphans,
      ...(parsed.outputDir !== undefined ? { outputDir: parsed.outputDir } : {}),
      ...(parsed.keepDays !== undefined ? { keepDays: parsed.keepDays } : {}),
    });
    return;
  }

  // doctor 同 cache 族：需要配置才能检查后端与缓存，但它自己绝不写盘、绝不改出口。
  if (parsed.type === 'doctor') {
    await runDoctor(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {});
    return;
  }

  // cache 族需要 config（缓存目录由它定）——首个"不跑任务却要求配置"的命令。
  if (parsed.type === 'cache') {
    let cacheConfig;
    try {
      cacheConfig = (await loadConfig(parsed.configPath)).cache;
    } catch (error: unknown) {
      writeError(`配置错误：${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
      return;
    }
    await runCacheCommand(parsed.action, cacheConfig);
    return;
  }

  let config;
  try {
    config = await loadConfig(parsed.configPath, {
      ...(parsed.type !== 'continue' && parsed.profile !== undefined ? { profile: parsed.profile } : {}),
      ...(parsed.outputDir !== undefined ? { traceDir: parsed.outputDir } : {}),
    });
  } catch (error: unknown) {
    writeError(`配置错误：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  let runtime;
  try {
    runtime = await buildRuntime(config, parsed.type === 'continue'
      ? {
          restoreSessionId: parsed.sessionId,
          ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
        }
      : {});
  } catch (error: unknown) {
    writeError(`装配失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  if (parsed.type === 'continue' && parsed.inject !== undefined) {
    try {
      await runtime.injectContext(parsed.inject, 'cli-inject');
    } catch (error: unknown) {
      writeError(`上下文注入失败：${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
      return;
    }
  }

  if (parsed.type === 'prompt') {
    await runPrompt(runtime, parsed.text);
    return;
  }
  await runRepl(runtime);
}

main().catch((error: unknown) => {
  writeError(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
