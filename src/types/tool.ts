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
  readonly properties?: Readonly<Record<string, JSONSchema>>;
  readonly items?: JSONSchema;
  /** `anyOf` / `oneOf` 允许的单个子 schema。 */
  readonly anyOf?: readonly JSONSchema[];
  readonly oneOf?: readonly JSONSchema[];
  readonly required?: readonly string[];
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly default?: unknown;
  readonly additionalProperties?: boolean | JSONSchema;
  /** 出现在转换后的 Zod 对象上，原样转发。 */
  readonly $defs?: Readonly<Record<string, JSONSchema>>;
}

/** 与参数一起传递给工具调用的上下文。 */
export interface ToolContext {
  //该调用所属对话的标识符。
  readonly sessionId: string;
  /**
   * 本次调用的取消信号，由编排层组合而成：运行级取消源（Ctrl+C、面板断连、
   * 将来父任务取消子任务）叠加单次调用的挂钟截止。工具不读它也能被循环兑底
   * （race 会放弃迟到的执行），但读了就能真正停下网络流与外部进程——能接尽接。
   * 工具实例跨调用复用，绝不得把这里的信号存成实例字段。
   */
  readonly signal?: AbortSignal;
}

/**
 * 工具执行的结果。
 *
 * 通过 `ok` 进行辨识，Agent 循环不中断，让调用方（大模型）须显式处理失败
 * 抛出的异常：
 * - 成功时在 `data` 中携带工具输出
 * - 失败时在 `error` 中携带模型可读的说明
 */
// 带有泛型和可辨识联合的返回类型，默认 data 为字符串
export type ToolResult<TData extends string = string> =
  | { readonly ok: true; readonly data: TData }
  | { readonly ok: false; readonly error: string };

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
   */
  readonly timeoutMs?: number;
  /** 使用模型提供的、原始的、不可信的参数执行工具。 */
  execute(args: unknown, context: ToolContext): Promise<ToolResult<TData>>;
}
