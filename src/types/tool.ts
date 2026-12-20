/**
 * 暴露给模型的工具契约。
 *
 * 名字、描述、参数声明构成模型看得见的自描述部分，执行方法做真正的工作。循环只按
 * 名字调度，永远不知道某个工具具体在干什么。
 *
 * Zod 是参数的唯一事实来源：实现私有保留校验规则，构造时从中派生一次对外声明的
 * JSON Schema，于是模型看到的形状和回来校验的形状永远不会脱节。
 */

/**
 * 描述工具参数的 JSON Schema 文档（draft-07 子集）。
 *
 * 这是实际发送给模型的数据形状。它永远不是手写的：
 * 它是通过 {@link zodSchemaToToolParameters} 从 Zod schema 派生出来的，
 * 该函数会剥离 DeepSeek / OpenAI 拒绝接收的顶层 `$schema` 键。
 */
export interface JSONSchema {
  readonly type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  readonly description?: string;

  /** 当 type 为 object 时，定义对象各属性的子 schema。*/
  readonly properties?: Readonly<Record<string, JSONSchema>>;
  /** 列出 properties 中必须存在的属性名。缺失任一即校验失败。*/
  readonly required?: readonly string[];
  /** 控制 properties 未声明的属性是否合法。*/
  readonly additionalProperties?: boolean | JSONSchema;

  /** 当 type 为 array 时，定义数组每个元素必须满足的 schema。*/
  readonly items?: JSONSchema;

  /** 限定值必须是数组中的某一个。*/
  readonly enum?: readonly (string | number | boolean | null)[];
  /** 子 schema 数组 */
  readonly anyOf?: readonly JSONSchema[];
  readonly oneOf?: readonly JSONSchema[];

  /** 校验器不会自动填充默认值；是否应用默认值取决于使用方。*/
  readonly default?: unknown;

  /** 存放可复用的子 schema 定义，供 $ref 引用，出现在转换后的 Zod 对象上，原样转发。 */
  readonly $defs?: Readonly<Record<string, JSONSchema>>;
}

/**
 * 并发安全声明：决定同一条 assistant 消息里的多个工具调用能否并行执行。
 *
 * - `parallel`：只读、无副作用、实例不持有单次调用状态的工具。循环会把连续的同声明
 *   调用放进一个 Promise.all；结果仍按调用在消息里的原始顺序写回窗口，因此重放字节一致。
 * - `serial`（缺省）：有副作用或依赖顺序的工具，逐个 await。缺省 serial 保证既有工具
 *   在新机制下行为不变，只有显式声明只读的工具才获得并行提速。
 *
 * 判据：execute 期间不写状态文件、不改动会话、不起有副作用子进程、不依赖另一调用的产物。
 * 网络类高频工具（抓取/搜索/读文件）是典型候选。
 */
export type ToolConcurrency = 'parallel' | 'serial';

/** 与参数一起传递给工具调用的上下文。 */
export interface ToolContext {
  /** 本次调用所属会话的标识符：工具据此把自己的产物关联回对话。 */
  readonly sessionId: string;
  /**
   * 本次调用的绝对挂钟截止（Date.now() 口径）：编排层把"工具自声明、全局缺省、运行级硬顶、
   * 剩余额度"取最小之后算出。省略 = 无外部时限。能交回部分结果的长循环工具应在它之前自行收尾。
   */
  readonly deadlineAtMs?: number;
  /**
   * 本次调用的取消信号，由编排层组合而成：运行级取消源（Ctrl+C、面板断连、
   * 将来父任务取消子任务）叠加单次调用的挂钟截止。工具不读它也能被循环兜底
   * （race 会放弃迟到的执行），但读了就能真正停下网络流、外部进程与目录遍历——能接尽接。
   * 取消判定统一使用 utils/abort 的 `aborted()`；就地读取属性会被类型收窄误判。
   * 工具实例跨调用复用，绝不得把这里的信号存成实例字段。
   */
  readonly signal?: AbortSignal;
}

/**
 * 失败类别：审计与体检按它聚合失败模式，而不是对 error 文本做正则。
 * 字段可选：存量工具可以逐步补齐，缺失时读侧当作 unknown 处理。
 */
export type ToolErrorKind =
  | 'invalid-args'   // 参数不合法（模型给的东西不可信，拒收）
  | 'policy'         // 安全策略拒收（SSRF、凭据名单、路径闸门、robots）
  | 'network'        // 网络层失败（连接、DNS、代理）
  | 'timeout'        // 超时
  | 'size'           // 体积超限（响应体、产物大小）
  | 'binary'         // 二进制内容（读成文本无意义）
  | 'not-found'      // 目标不存在
  | 'empty';         // 取到了但内容为空（访客墙、空正文）

/**
 * 结果来源：这条事实是从哪来的。审计靠它区分"刚抓的"与"六小时前的缓存"——
 * 方括号标签是写给模型看的文案，这个字段是写给审计看的事实。
 */
export type ToolResultSource =
  | 'network'           // 真实网络请求
  | 'cache-fresh'       // 缓存新鲜命中（未发网络）
  | 'cache-revalidate'  // 缓存再验证命中（304）
  | 'cache-stale'       // 再验证失败，降级用旧副本
  | 'disk';             // 本地盘上已有

/**
 * 工具执行的结果：靠 `ok` 判别的可辨识联合。
 *
 * 失败不是异常而是返回值——循环把 `{ ok: false }` 原样回喂给模型，让它自己改道，
 * 一次工具失败不该终结整轮任务。`error` 因此是写给人和模型读的说明，不是堆栈；
 * `errorKind` 是写给审计看的事实类别，`source`（成功分支）写给审计看来源；
 * `images`（成功分支）携带内联图像附件，由循环转成模型可读的图片消息。
 */
/** 工具产物里的图片附件：base64 载荷，由循环转成模型可读的内联图片消息。 */
export interface ImageAttachment {
  readonly mediaType: string;
  readonly data: string;
}

/** 平台级不可达：错误回执里带 host，让循环与模型都知道这是域名级障碍，别在该域继续试工具。 */
export interface UnreachableSignal {
  readonly host: string;
}

export type ToolResult<TData extends string = string> =
  | { readonly ok: true; readonly data: TData; readonly source?: ToolResultSource; readonly images?: readonly ImageAttachment[] | undefined }
  | { readonly ok: false; readonly error: string; readonly errorKind?: ToolErrorKind; readonly unreachable?: UnreachableSignal | undefined };

/**
 * 模型可以调用的能力。
 * 契约：
 * - `name` 在 {@link AgentLoop} 内唯一，且跨多次运行保持稳定。
 * - `parameters` 是参数对象的 JSON Schema，从工具的 Zod schema 派生而来，
 *   且可以安全地原样嵌入模型请求中。
 * - 实例是长生命周期的，且可以在多次运行之间共享；它们绝不能持有
 *   每次调用的可变状态（不缓存 `AbortSignal`，不保留请求计数器）。
 * - `execute` 接收原始的、不可信的模型提供参数，并且必须在做任何工作之前
 *   自行校验它们。
 * - `execute` 绝不能因为预期内的失败而抛出异常；而是返回 `{ ok: false }`。
 *   被抛出的异常会被循环视为 Bug。
 */
export interface Tool<TData extends string = string> {
  /** 唯一的工具标识符，由 {@link ToolCall.name} 引用。 */
  readonly name: string;
  /** 人类/模型可读的说明，解释何时使用该工具。 */
  readonly description: string;
  /** {@link Tool#execute} 接受的参数对象的 JSON Schema。 */
  readonly parameters: JSONSchema;
  /**
   * 应用于 *单次* `execute` 调用的挂钟截止时间（毫秒）。
   *
   * 每次执行都从这个值派生自己的截止时间，因此限制是每次调用的，而不是每个实例的。
   * 强制点在编排层：超时后循环立即回喂超时错误继续运转，不依赖工具自觉；省略则
   * 退回装配注入的全局缺省（config defaults.toolTimeoutMs），两者皆无则无限制运行。
   * 长耗时工具（批量、外部下载器）应显式声明高于缺省值，否则会被全局兜底误杀。
   * 装配层还可以再压一道上限：`toolTimeoutCapMs` 与本值取小，连这里的显式声明也封顶；
   * 限时场景（评测一题一进程）下，声明豁免反而会成为吃光整轮预算的那一个。
   */
  readonly timeoutMs?: number;
  /**
   * 并发安全声明（缺省 'serial'）：见 {@link ToolConcurrency}。
   * 只读、无副作用、无跨调用可变状态的工具有资格声明 'parallel'，同轮相邻调用将被并行执行；
   * 结果按调用原始顺序写回，故不破坏重放字节一致。拿不准就保持 serial。
   */
  readonly concurrency?: ToolConcurrency;
  /** 使用模型提供的、原始的、不可信的参数执行工具。 */
  execute(args: unknown, context: ToolContext): Promise<ToolResult<TData>>;
}
