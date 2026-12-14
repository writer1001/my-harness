/**
 * parse-args.ts —— 把命令行翻译成"用户想走哪条路"
 *
 * main() 的第一步：argv 进、可辨识联合出，不做任何副作用。这个联合类型即本模块
 * 的产出契约——派发端按 type 穷尽 switch；新增子命令就是在类型里加一支、在 main
 * 里加一臂。选项两种写法（空格分写与等号连写）在此归一。
 */
export type CliParseResult =
  | { readonly type: 'help' }
  | { readonly type: 'preview'; readonly mode: 'stream' | 'block' }
  | { readonly type: 'panel'; readonly configPath?: string; readonly port?: number }
  | { readonly type: 'bench'; readonly baseUrl: string; readonly key: string; readonly text: string;
      readonly configPath?: string; readonly profile?: string }
  | { readonly type: 'trace'; readonly action: 'list'; readonly outputDir?: string }
  | { readonly type: 'trace'; readonly action: 'show'; readonly target: string; readonly outputDir?: string }
  | { readonly type: 'trace'; readonly action: 'review'; readonly target: string; readonly outputDir?: string }
  | { readonly type: 'trace'; readonly action: 'rename'; readonly target: string; readonly newTitle: string; readonly outputDir?: string }
  | { readonly type: 'trace'; readonly action: 'remove'; readonly targets: readonly string[]; readonly outputDir?: string }
  | { readonly type: 'cache'; readonly action: 'stat' | 'clear'; readonly configPath?: string }
  | { readonly type: 'prune'; readonly apply: boolean; readonly orphans: boolean; readonly keepDays?: number; readonly outputDir?: string }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'repl'; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string }
  | { readonly type: 'prompt'; readonly text: string; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string }
  | { readonly type: 'continue'; readonly sessionId: string; readonly configPath?: string; readonly profile?: string; readonly outputDir?: string; readonly inject?: string }
  | { readonly type: 'doctor'; readonly configPath?: string };

export function parseArgs(argv: readonly string[]): CliParseResult {
  // 评测形态先判：Runner 把题目原文作为 prompt 后那一个 token 整段交下来，题面可能以 --
  // 开头、也可能含裸词。与通用选项解析混在一起必然出两类致命误读——把题目当选项，或
  // 静默截断题目后照跑（后者会把半道题当整道题作答，分数归零且无任何提示）。
  const bench = matchBenchForm(argv);
  if (bench.kind === 'ok') {return bench.result;}
  if (bench.kind === 'error') {return { type: 'error', message: bench.message };}
  let configPath: string | undefined; // 收集 --config 给的路径
  let profile: string | undefined;    // 收集 --profile 给的角色名
  let outputDir: string | undefined;  // 收集 --outputdir 给的 trace 目录
  let inject: string | undefined;
  let port: number | undefined;       // 收集 --port 给的面板端口
  let keepDays: number | undefined;   // 收集 --keep-days 给的天数阈值（prune）
  let applyFlag = false;              // --apply：prune 的真删开关，缺省只预览
  let orphansFlag = false;            // --orphans：prune 切到产物账实核对模式
  const positionals: string[] = [];   // 收集不带 -- 的位置参数

  // 用手写 for 循环（而非 for...of）：因为带值选项要看下一个 token。
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    // noUncheckedIndexedAccess 开着：数组下标取出来是 string | undefined，需先判空。
    if (token === undefined) {continue;}

    // ① -h/--help 优先级最高：后面的参数不再看。
    if (token === '-h' || token === '--help') {
      return { type: 'help' };
    }

    // ② 带值的选项：--config / --profile / --outputdir / --port / --keep-days / --inject，统一取下一个 token 作值。
    if (token === '--config' || token === '--profile' || token === '--outputdir' || token === '--port' || token === '--keep-days' || token === '--inject') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        return { type: 'error', message: `${token} 后必须跟一个值` };
      }
      if (token === '--config') {configPath = value;}
      else if (token === '--profile') {profile = value;}
      else if (token === '--inject') {inject = value;}
      else if (token === '--keep-days') {
        keepDays = Number.parseInt(value, 10);
        if (!Number.isInteger(keepDays) || keepDays < 0 || String(keepDays) !== value.trim()) {
          return { type: 'error', message: `--keep-days 需要非负整数，得到 "${value}"` };
        }
      }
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
    if (token.startsWith('--inject=')) {inject = token.slice('--inject='.length); continue;}
    if (token.startsWith('--port=')) {
      port = Number.parseInt(token.slice('--port='.length), 10);
      if (!Number.isFinite(port) || port < 1 || port > 65_535) {
        return { type: 'error', message: `--port 需要 1-65535 的数字，得到 "${token.slice('--port='.length)}"` };
      }
      continue;
    }
    if (token.startsWith('--keep-days=')) {
      keepDays = Number.parseInt(token.slice('--keep-days='.length), 10);
      if (!Number.isInteger(keepDays) || keepDays < 0 || String(keepDays) !== token.slice('--keep-days='.length).trim()) {
        return { type: 'error', message: `--keep-days 需要非负整数，得到 "${token.slice('--keep-days='.length)}"` };
      }
      continue;
    }

    // ③.5 布尔旗标：只对 prune 有意义，误用给别的子命令时在尾部统一报错。
    if (token === '--apply') {applyFlag = true; continue;}
    if (token === '--orphans') {orphansFlag = true; continue;}

    // ④ 其它 -- 开头的都是不认识的选项。
    if (token.startsWith('--')) {
      return { type: 'error', message: `未知选项 "${token}"` };
    }

    // ⑤ 不是选项，就归入位置参数。
    positionals.push(token);
  }

  // 遍历结束，开始认领位置参数里的第一个词，即子命令。
  const command = positionals[0];

  // prune 专用旗标误用于别的子命令：报错而不是静默忽略。
  if (command !== 'prune' && (applyFlag || orphansFlag || keepDays !== undefined)) {
    return { type: 'error', message: '--apply / --orphans / --keep-days 只对 prune 子命令有意义' };
  }

  if (inject !== undefined && command !== 'continue') {
    return { type: 'error', message: '--inject 只对 continue 子命令有意义' };
  }
  if (inject?.trim() === '') {return { type: 'error', message: '--inject 的上下文不能为空' };}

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

  // 子命令 prune：历史/产物批量治理（缺省预览；--apply 真删；--orphans 切产物账实核对）。
  if (command === 'prune') {
    if (positionals.length > 1) {
      return { type: 'error', message: 'prune 不接受位置参数（选项请用 --keep-days / --apply / --orphans）' };
    }
    return {
      type: 'prune', apply: applyFlag, orphans: orphansFlag,
      ...(keepDays !== undefined ? { keepDays } : {}),
      ...(outputDir !== undefined ? { outputDir } : {}),
    };
  }

  // 子命令 doctor：适配器自检（只读：不写盘、不改出口、不烧额度）。
  if (command === 'doctor') {
    if (positionals.length > 1) {
      return { type: 'error', message: 'doctor 不接受位置参数（配置路径请用 --config）' };
    }
    return {
      type: 'doctor',
      ...(configPath !== undefined ? { configPath } : {}),
    };
  }

  // 子命令 preview：输出效果目检（合成数据，不需配置；`preview block` 切一次性模式）。
  if (command === 'preview') {
    const sub = positionals[1];
    if (sub === undefined) {return { type: 'preview', mode: 'stream' };}
    if (sub === 'block') {return { type: 'preview', mode: 'block' };}
    return { type: 'error', message: 'preview 只认一个可选参数：block（缺省=流式节奏）' };
  }

  // 子命令 trace：list / show / review / rename / remove。
  // rename/remove/review 为保留词：标题恰为它们时用 ID/文件路径定位（开发阶段接受此取舍，换取无歧义解析）。
  // list 同例显式接住：不接则被当成会话目标，报出"未找到会话：list"这种让人怀疑人生的错。
  if (command === 'trace') {
    const withDir = <T extends object>(rest: T): T & { outputDir?: string } => outputDir !== undefined ? { ...rest, outputDir } : rest;
    const second = positionals[1];
    if (second === undefined || second === 'list') {return withDir({ type: 'trace', action: 'list' } as const);}

    if (second === 'review') {
      const target = positionals[2];
      if (target === undefined) {
        return { type: 'error', message: 'trace review 需要 <标题|ID|文件> 目标' };
      }
      if (positionals.length > 3) {
        return { type: 'error', message: 'trace review 只接受一个目标参数' };
      }
      return withDir({ type: 'trace', action: 'review', target } as const);
    }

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
      ...(inject !== undefined ? { inject } : {}),
      ...(configPath !== undefined ? { configPath } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(outputDir !== undefined ? { outputDir } : {}),
    };
  }

  // 都不是 → 不认识的命令。不猜意图（按长度或空格判"像不像任务"对中文天然失效：
  // 一句中文任务往往不到 16 字又不含空格），而是无条件给出两条出路：漏写了 prompt 子命令，
  // 以与完整的子命令名单。后者本来就是用户接下来要查的东西，不必让人再去跑一次 --help。
  return {
    type: 'error',
    message: `未知命令 "${command.length > 24 ? `${command.slice(0, 24)}…` : command}"。`
      + '若这是一段任务，请写成 dsh prompt "…"；子命令：prompt / continue / trace / cache / prune / doctor / panel / preview',
  };
}

/** matchBenchForm 的三种结论：不是评测形态 / 是且完整 / 是但残缺或多余。 */
type BenchMatch =
  | { readonly kind: 'none' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ok'; readonly result: Extract<CliParseResult, { readonly type: 'bench' }> };

/**
 * 评测形态识别（Harness Bench 契约：`dsh --baseurl <地址> --key <凭据> prompt "<题目>"`）。
 *
 * 两条规则各自挡住一类事故：
 * - **--baseurl 与 --key 必须成对**（任一出现即按评测解析）。半套参数静默按普通 prompt 跑，
 *   会把评测题烧成本地 key 的日常任务——那是凭据外泄，不只是成绩问题。
 * - **prompt 后紧跟的那一个 token 是题目原文，永不作为选项解释**；它前后的其它 token 仍按
 *   选项解析，所以地址与凭据写在题面前后都认（Runner 用固定顺序，本地手测常换顺序）。
 *   题面之外再出现裸词时报错而不是只取第一段：忘记引号的题面被截断后照跑，是零分且无提示。
 * - --outputdir 在此形态下有意无视：轨迹落点是契约的一部分，可调即不可复现。
 */
function matchBenchForm(argv: readonly string[]): BenchMatch {
  const hasFlag = (name: string): boolean => argv.some((token) => token === name || token.startsWith(`${name}=`));
  if (!hasFlag('--baseurl') && !hasFlag('--key')) {return { kind: 'none' };}
  if (argv.includes('--help') || argv.includes('-h')) {return { kind: 'none' };} // 帮助优先级最高，交回通用解析
  const at = argv.indexOf('prompt');
  if (at < 0) {return { kind: 'error', message: '评测形态（--baseurl/--key）只配 prompt 子命令：一次一题，跑完即退' };}

  let baseUrl: string | undefined;
  let key: string | undefined;
  let configPath: string | undefined;
  let profile: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    if (index === at + 1) {continue;} // 题目原文：不解析
    const token = argv[index] ?? '';
    if (token === 'prompt') {continue;}
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = eq > 0 ? token.slice(0, eq) : token;
    const inline = eq > 0 ? token.slice(eq + 1) : undefined;
    const value = inline ?? argv[index + 1];
    if (name === '--baseurl') {baseUrl = value;}
    else if (name === '--key') {key = value;}
    else if (name === '--config') {configPath = value;}
    else if (name === '--profile') {profile = value;}
    else if (name === '--outputdir') {/* 有意无视 */}
    else if (token.startsWith('--')) {return { kind: 'error', message: `评测形态不认识选项 "${token}"（选项须写在 prompt 之前）` };}
    else {return { kind: 'error', message: '评测形态的题目须整段引号：prompt 后只接一个参数（多余的裸词意味着题面会被截断）' };}
    // 空格分写要把值一并消费掉，否则值本身会被当成裸词——`--baseurl b` 里的 b
    // 会被判成"题面没引号"，整条评测命令当场失败（写错这一行时 e2e 正是这么炸的）。
    // 两个例外：值恰好是题目原文（at+1）时不吞，值恰好是 prompt 子命令时也不吞。
    const valueIndex = index + 1;
    if (inline === undefined && valueIndex !== at + 1 && argv[valueIndex] !== 'prompt') {index = valueIndex;}
  }

  // 缺件判定直接写在条件里：引入中间变量会挡住类型收紧（下面要用非空的 baseUrl/key）。
  if (baseUrl === undefined || key === undefined) {
    const missing = baseUrl === undefined && key === undefined ? '--baseurl 与 --key'
      : baseUrl === undefined ? '--baseurl' : '--key';
    return { kind: 'error', message: `评测形态缺 ${missing}：--baseurl 与 --key 必须成对出现` };
  }
  const text = argv[at + 1];
  if (text === undefined || text.trim() === '') {return { kind: 'error', message: '评测形态缺题目：prompt 后必须跟一段引号内的题目原文' };}
  return {
    kind: 'ok',
    result: {
      type: 'bench', baseUrl, key, text,
      ...(configPath !== undefined ? { configPath } : {}),
      ...(profile !== undefined ? { profile } : {}),
    },
  };
}
