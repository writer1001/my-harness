/**
 * models.ts —— 模型清单探测（"这个端点里有哪些模型"的唯一接触面）
 *
 * 存在理由：Harness Bench 的启动参数只有地址与凭据，没有模型名，而模型名是发请求
 * 必填的。适配层需要一条不猜的通路：GET {baseurl}/models（OpenAI 方言的清单端点）。
 * 报文形状的知识必须留在本层——core/cli/bench 里出现 wire 字段就是分层违约（AGENTS.md）。
 * 探测失败不是错误而是"信息缺失"：结果以 error 字段回给调用方自行决定回退顺序，
 * 绝不抛穿——清单端点未开放是常见形态（401/404），为它炸启动流程本末倒置。
 */
import { z } from 'zod';

/** 只认 OpenAI 方言的清单形状；其余键剥掉不管（passthrough 字段无人消费）。 */
const modelsResponseSchema = z.object({
  data: z.array(z.object({ id: z.string() }).passthrough()),
});

export interface ModelProbeOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;   // 测试注入
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;         // 缺省 8000：清单是辅助信息，不值得让启动等它
}

export interface ModelProbeResult {
  /** 成功且非空的名字清单（按端点返回顺序）。 */
  readonly names?: readonly string[];
  /** 失败原因（HTTP 状态 / 形状不符 / 网络）。与 names 恰有一个有值。 */
  readonly error?: string;
}

/** 探测模型清单。永不 throw：所有失败都归入 error 字段。 */
export async function probeModels(options: ModelProbeOptions): Promise<ModelProbeResult> {
  const baseUrl = options.baseUrl.replace(/\/$/, ''); // 与 provider 同一口径：去尾斜杠防双斜杠
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${options.apiKey}` },
      signal: AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 8_000), ...(options.signal ? [options.signal] : [])]),
    });
    if (!response.ok) {return { error: `HTTP ${response.status}` };}
    let parsed: unknown;
    try {parsed = await response.json();}
    catch {return { error: '响应不是 JSON' };}
    const result = modelsResponseSchema.safeParse(parsed);
    if (!result.success) {return { error: '响应形状不是 {data:[{id}]}（可能未开放清单端点）' };}
    const names = [...new Set(result.data.data.map((entry) => entry.id))].filter((id) => id !== '');
    if (names.length === 0) {return { error: '清单为空' };}
    return { names };
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return { error: reason };
  }
}
