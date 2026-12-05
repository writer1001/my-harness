/**
 * 暴露给模型的工具契约。
 *
 * 工具需要自描述的能力：`name`、`description` 和 `parameters` 构成了面向模型的契约，
 * 而 `execute` 负责执行实际的工作。循环永远不知道工具具体做什么 —— 它只通过
 * {@link Tool.name} 进行调度。
 *
 * Zod 依然是参数的唯一事实来源：具体实现私有地保留它们的 Zod schema，并在构造时
 * 从中派生一次 `parameters`，因此对外宣告的 schema 和运行时校验永远不会脱节。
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
  // 可选的进程级取消信号，只由外部（如Ctrl+C）触发
  // 工具实例是被对话复用的，每次调用都会重置截止时间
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
   * 省略则无限制运行。
   */
  readonly timeoutMs?: number;
  /** 使用模型提供的、原始的、不可信的参数执行工具。 */
  execute(args: unknown, context: ToolContext): Promise<ToolResult<TData>>;
}
