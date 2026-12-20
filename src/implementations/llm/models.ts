/**
 * models.ts —— 模型清单探测（"探测这个端点里有哪些模型"）
 *
 * Harness Bench 的启动参数只有地址与凭据，没有模型名，而模型名是发请求必填的。
 * GET {baseurl}/models（OpenAI 方言的清单端点）。
 */
import { z } from 'zod';
import { endpointUrl } from './endpoint.js';

/** 只认 OpenAI 方言的清单形状；其余键剥掉不管（passthrough 字段无人消费）。 */
const modelsResponseSchema = z.object({
  data: z.array(z.object({ id: z.string() }).passthrough()),
});

/** 清单探测的缺省超时（毫秒）：清单是辅助信息，不值得让启动等它。 */
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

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

/** 探测模型清单。所有失败归入 error 字段。 */
export async function probeModels(options: ModelProbeOptions): Promise<ModelProbeResult> {
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(endpointUrl(options.baseUrl, '/models'), {
      method: 'GET',
      headers: { Authorization: `Bearer ${options.apiKey}` },
      signal: AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]),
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
