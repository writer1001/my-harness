/**
 * arguments.ts —— 解析模型给出的工具参数串
 *
 * 解决的问题：模型调用工具时，arguments 是 JSON 字符串，需转回对象供工具读取；
 * 坏 JSON 或非对象一律回退空对象，保证循环不因参数解析崩溃。core 与 llm 两处共用。
 */

/** 把原始 JSON 参数串解析为对象；非对象或解析失败时回退空对象。 */
export function parseToolArguments(raw: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {return {};}
}
