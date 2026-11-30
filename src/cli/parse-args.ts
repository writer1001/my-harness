/**
 * parse-args.ts —— 命令行的「翻译器」
 *
 * 作用：把「命令行的一串字符串」翻译成「用户想走哪条路」的结构化结果。
 * 它是 main() 的第一步，也是「可辨识联合」典型的例子。
 */
export type CliParseResult =
  | { readonly type: 'help' }
  | { readonly type: 'trace'; readonly action: 'list' | 'show'; readonly target?: string; readonly outputDir?: string }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'repl'; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string }
  | { readonly type: 'prompt'; readonly text: string; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string }
  | { readonly type: 'continue'; readonly sessionId: string; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string };

export function parseArgs(argv: readonly string[]): CliParseResult {
  let configPath: string | undefined; // 收集 --config 给的路径
  let profile: string | undefined;    // 收集 --profile 给的角色名
  let outputDir: string | undefined;  // 收集 --outputdir 给的 trace 目录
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

    // ② 带值的选项：--config / --profile / --outputdir，统一「取下一个 token」。
    if (token === '--config' || token === '--profile' || token === '--outputdir') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        return { type: 'error', message: `${token} 后必须跟一个值` };
      }
      if (token === '--config') {configPath = value;}
      else if (token === '--profile') {profile = value;}
      else {outputDir = value;}
      index += 1;
      continue;
    }

    // ③ 支持 --config=路径 / --profile=名 / --outputdir=目录 的等号写法。
    if (token.startsWith('--config=')) {configPath = token.slice('--config='.length); continue;}
    if (token.startsWith('--profile=')) {profile = token.slice('--profile='.length); continue;}
    if (token.startsWith('--outputdir=')) {outputDir = token.slice('--outputdir='.length); continue;}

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

  // 子命令 trace：有第二个位置参数 = 查看某个，没有 = 列出全部。
  if (command === 'trace') {
    const target = positionals[1];
    if (target === undefined) {
      return { type: 'trace', action: 'list', ...(outputDir !== undefined ? { outputDir } : {}) };
    }
    if (positionals.length > 2) {
      return { type: 'error', message: 'trace 命令最多接受一个目标参数' };
    }
    return { type: 'trace', action: 'show', target, ...(outputDir !== undefined ? { outputDir } : {}) };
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
