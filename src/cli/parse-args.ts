/**
 * parse-args.ts —— 命令行的「翻译器」
 *
 * 作用：把「命令行的一串字符串」翻译成「用户想走哪条路」的结构化结果。
 * 它是 main() 的第一步，也是「可辨识联合」典型的例子。
 */
export type CliParseResult =
  | { readonly type: 'help' }
  | { readonly type: 'preview'; readonly mode: 'stream' | 'block' }
  | { readonly type: 'panel'; readonly configPath?: string; readonly port?: number }
  | { readonly type: 'trace'; readonly action: 'list'; readonly outputDir?: string }
  | { readonly type: 'trace'; readonly action: 'show'; readonly target: string; readonly outputDir?: string }
  | { readonly type: 'trace'; readonly action: 'rename'; readonly target: string; readonly newTitle: string; readonly outputDir?: string }
  | { readonly type: 'trace'; readonly action: 'remove'; readonly targets: readonly string[]; readonly outputDir?: string }
  | { readonly type: 'cache'; readonly action: 'stat' | 'clear'; readonly configPath?: string }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'repl'; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string }
  | { readonly type: 'prompt'; readonly text: string; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string }
  | { readonly type: 'continue'; readonly sessionId: string; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string };

export function parseArgs(argv: readonly string[]): CliParseResult {
  let configPath: string | undefined; // 收集 --config 给的路径
  let profile: string | undefined;    // 收集 --profile 给的角色名
  let outputDir: string | undefined;  // 收集 --outputdir 给的 trace 目录
  let port: number | undefined;       // 收集 --port 给的面板端口
  const positionals: string[] = [];   // 收集不带 -- 的「位置参数」

  // 用手写 for 循环（而非 for...of）：因为带值选项要看下一个 token。
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    // noUncheckedIndexedAccess 开着：数组下标取出来是 string | undefined，需先判空。
    if (token === undefined) {continue;}

    // ① -h/--help 优先级最高：后面的参数不再看。
    if (token === '-h' || token === '--help') {
      return { type: 'help' };
    }

    // ② 带值的选项：--config / --profile / --outputdir / --port，统一「取下一个 token」。
    if (token === '--config' || token === '--profile' || token === '--outputdir' || token === '--port') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        return { type: 'error', message: `${token} 后必须跟一个值` };
      }
      if (token === '--config') {configPath = value;}
      else if (token === '--profile') {profile = value;}
      else if (token === '--port') {
        port = Number.parseInt(value, 10);
        if (!Number.isFinite(port) || port < 1 || port > 65_535) {
          return { type: 'error', message: `--port 需要 1-65535 的数字，得到 "${value}"` };
        }
      }
      else {outputDir = value;}
      index += 1;
      continue;
    }

    // ③ 支持 --config=路径 / --profile=名 / --outputdir=目录 / --port=N 的等号写法。
    if (token.startsWith('--config=')) {configPath = token.slice('--config='.length); continue;}
    if (token.startsWith('--profile=')) {profile = token.slice('--profile='.length); continue;}
    if (token.startsWith('--outputdir=')) {outputDir = token.slice('--outputdir='.length); continue;}
    if (token.startsWith('--port=')) {
      port = Number.parseInt(token.slice('--port='.length), 10);
      if (!Number.isFinite(port) || port < 1 || port > 65_535) {
        return { type: 'error', message: `--port 需要 1-65535 的数字，得到 "${token.slice('--port='.length)}"` };
      }
      continue;
    }

    // ④ 其它 -- 开头的都是不认识的选项。
    if (token.startsWith('--')) {
      return { type: 'error', message: `未知选项 "${token}"` };
    }

    // ⑤ 不是选项，就归入位置参数。
    positionals.push(token);
  }

  // 遍历结束，开始认领位置参数里的第一个词（即「子命令」）。
  const command = positionals[0];

  // 没有子命令 → 进交互模式（repl）。
  if (command === undefined) {
    return {
      type: 'repl',
      ...(configPath !== undefined ? { configPath } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(outputDir !== undefined ? { outputDir } : {}),
    };
  }

  // 子命令 prompt → 单次任务；剩余位置参数拼起来就是任务文字。
  if (command === 'prompt') {
    const text = positionals.slice(1).join(' ').trim();
    if (text === '') {
      return { type: 'error', message: 'prompt 命令缺少任务内容（例如 `dsh prompt "任务"`）' };
    }
    return {
      type: 'prompt', text,
      ...(configPath !== undefined ? { configPath } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(outputDir !== undefined ? { outputDir } : {}),
    };
  }

  // 子命令 panel：起本地工作面板（需 config 定 traceDir/cache；端口缺省 10101）。
  if (command === 'panel') {
    if (positionals.length > 1) {
      return { type: 'error', message: 'panel 不接受额外位置参数（端口请用 --port）' };
    }
    return {
      type: 'panel',
      ...(configPath !== undefined ? { configPath } : {}),
      ...(port !== undefined ? { port } : {}),
    };
  }

  // 子命令 preview：输出效果目检（合成数据，不需配置；`preview block` 切一次性模式）。
  if (command === 'preview') {
    const sub = positionals[1];
    if (sub === undefined) {return { type: 'preview', mode: 'stream' };}
    if (sub === 'block') {return { type: 'preview', mode: 'block' };}
    return { type: 'error', message: 'preview 只认一个可选参数：block（缺省=流式节奏）' };
  }

  // 子命令 trace：list / show / rename / remove。
  // rename/remove 为保留词：标题恰为它们时用 ID/文件路径定位（开发阶段接受此取舍，换取无歧义解析）。
  if (command === 'trace') {
    const withDir = <T extends object>(rest: T): T & { outputDir?: string } => outputDir !== undefined ? { ...rest, outputDir } : rest;
    const second = positionals[1];
    if (second === undefined) {return withDir({ type: 'trace', action: 'list' } as const);}

    if (second === 'rename') {
      const target = positionals[2];
      const newTitle = positionals[3];
      if (target === undefined || newTitle === undefined) {
        return { type: 'error', message: 'trace rename 需要 <标题|ID|文件> 与 <新标题>（含空格请引号成一段）' };
      }
      if (positionals.length > 4) {
        return { type: 'error', message: 'trace rename 的新标题只接受一个参数（含空格请引号）' };
      }
      return withDir({ type: 'trace', action: 'rename', target, newTitle } as const);
    }

    if (second === 'remove') {
      const targets = positionals.slice(2);
      if (targets.length === 0) {
        return { type: 'error', message: 'trace remove 需要至少一个目标（空格分隔多个）' };
      }
      return withDir({ type: 'trace', action: 'remove', targets } as const);
    }

    if (positionals.length > 2) {
      return { type: 'error', message: 'trace 查看只接受一个目标参数' };
    }
    return withDir({ type: 'trace', action: 'show', target: second } as const);
  }

  // 子命令 cache：响应缓存的查看与清理（需 config：缓存目录由它定）。
  if (command === 'cache') {
    const action = positionals[1];
    if (action !== 'stat' && action !== 'clear') {
      return { type: 'error', message: 'cache 子命令只认 stat / clear' };
    }
    return {
      type: 'cache', action,
      ...(configPath !== undefined ? { configPath } : {}),
    };
  }

  // 子命令 continue：恢复某次会话继续对话；第二个位置参数是会话 ID（必填）。
  if (command === 'continue') {
    const sessionId = positionals[1];
    if (sessionId === undefined) {
      return { type: 'error', message: 'continue 命令需要会话 ID（例如 `dsh continue <id>`）' };
    }
    if (positionals.length > 2) {
      return { type: 'error', message: 'continue 命令只接受一个会话 ID' };
    }
    return {
      type: 'continue', sessionId,
      ...(configPath !== undefined ? { configPath } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(outputDir !== undefined ? { outputDir } : {}),
    };
  }


  // 都不是 → 不认识的命令。
  return { type: 'error', message: `未知命令 "${command}"` };
}
