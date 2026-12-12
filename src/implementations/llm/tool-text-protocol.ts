/**
 * tool-text-protocol.ts —— 文本工具协议包装器（工具轴的兜底模式）
 *
 * 解决的问题：不是所有端点/模型都支持原生函数调用——网关后面挂的小模型、只提供纯文本
 * 补全的兼容接口都是常态。没有工具能力，整个 harness 就退化成会聊天的模型。本装饰器
 * 给任意 LLMProvider 补上这条能力：把工具声明渲染进 system，要求模型用固定形状的
 * JSON 块表达调用，回来再解析回 ToolCall。方言无关，套谁都能用。
 *
 * 代价要如实标注两条：调用信息以纯文本形态过一遍模型，遵守度低于原生通道（所以解析
 * 失败一律 fail-open 当最终回答，绝不硬猜）；流式模式下无法边看边判定，只能缓冲到
 * 结束再吐，该后端的流式体验降级为"一次性"。supportsTools=false 的端点本就稀有，
 * 这两条换"能力存在"是划算的。
 */
import { randomUUID } from 'node:crypto';
import type { ChatOptions, ChatResponse, LLMProvider, Message, StreamChunk, Tool } from '../../types/index.js';
import { createMessage } from '../session/index.js';
import type { ToolCall } from '../../types/index.js';

/** 协议说明：追加进 system 的固定段落。形状示例必须与 parseCall 同步改。 */
const PROTOCOL_NOTE = [
  '[文本工具协议] 当前后端以文本协议代函数调用。可用工具如下，参数为 JSON Schema：',
  '调用工具时：输出且仅输出一个 ```json 代码块，形如 {"call":{"name":"工具名","arguments":{...}}}，不得附其他文字。',
  '完成任务时：直接输出面向用户的最终回答，不要提及本协议。',
].join('\n');

export class TextToolProtocolProvider implements LLMProvider {
  readonly model: string;
  private readonly inner: LLMProvider;

  constructor(inner: LLMProvider) {
    this.inner = inner;
    this.model = inner.model;
  }

  async chat(history: readonly Message[], options: ChatOptions = {}): Promise<ChatResponse> {
    const tools = options.tools ?? [];
    if (tools.length === 0) {return this.inner.chat(history, options);}

    const response = await this.inner.chat(attachProtocol(history, tools), stripTools(options));
    const text = response.message.content
      .filter((p) => p.type === 'text')
      .map((p) => (p.type === 'text' ? p.text : ''))
      .join('');
    const call = parseCall(text);
    if (call === undefined) {return response;}
    return {
      message: createMessage({ role: 'assistant', content: stripCall(text), toolCalls: [call] }),
      ...(response.usage !== undefined ? { usage: response.usage } : {}),
      finishReason: 'tool_calls',
    };
  }

  async *chatStream(
    history: readonly Message[],
    options: ChatOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    const tools = options.tools ?? [];
    if (tools.length === 0) {
      yield* this.inner.chatStream(history, options);
      return;
    }

    // 缓冲到结束再判定协议：文本通道没有"这是不是调用块"的流式判据，只能事后解析。
    let full = '';
    let innerEnd: StreamChunk | undefined;
    const passThrough: StreamChunk[] = [];
    for await (const chunk of this.inner.chatStream(attachProtocol(history, tools), stripTools(options))) {
      if (chunk.type === 'text-delta') {full += chunk.delta;}
      else if (chunk.type === 'end') {innerEnd = chunk;}   // 收尾原因要留住：length=截断，吞掉=假收敛
      else {passThrough.push(chunk);}
    }
    for (const chunk of passThrough) {yield chunk;}

    const call = parseCall(full);
    if (call !== undefined) {
      const rest = stripCall(full);
      if (rest !== '') {yield { type: 'text-delta', delta: rest };}
      yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: JSON.stringify(call.arguments) };
      yield { type: 'end', finishReason: 'tool_calls' };
      return;
    }
    if (full !== '') {yield { type: 'text-delta', delta: full };}
    // fail-open 交回原文时沿用后端的收尾原因；只有后端没给才默认 stop。
    const reason = innerEnd !== undefined && 'finishReason' in innerEnd ? innerEnd.finishReason : undefined;
    yield { type: 'end', ...(reason !== undefined ? { finishReason: reason } : {}) };
  }
}

/** 工具清单渲染进 system：已有 system 则追加其尾，没有则补一条。 */
function attachProtocol(history: readonly Message[], tools: readonly Tool[]): Message[] {
  const listing = tools
    .map((tool) => `- ${tool.name}：${tool.description}\n  参数：${JSON.stringify(tool.parameters)}`)
    .join('\n');
  const note = `${PROTOCOL_NOTE}\n\n${listing}`;

  const first = history[0];
  if (first !== undefined && first.role === 'system') {
    return history.map((message, i) => i === 0 ? appendSystemNote(message, note) : message);
  }
  return [createMessage({ role: 'system', content: note }), ...history];
}

function appendSystemNote(message: Message, note: string): Message {
  return createMessage({ role: 'system', content: [...message.content, { type: 'text', text: note }] });
}

function stripTools(options: ChatOptions): ChatOptions {
  const { tools: _omit, ...rest } = options;
  return rest;
}

/**
 * 解析调用块：优先最后一个围栏 JSON（协议要求独占，取末块容忍模型先寒暄），
 * 退回裸对象写法。校验 name 为非空字符串、arguments 为对象；任何不符返回
 * undefined——fail-open 当最终回答，比替模型瞎猜调用安全。
 */
export function parseCall(text: string): ToolCall | undefined {
  // 候选从后往前试：协议要求独占一桶，但模型多话是常态。旧的"只看末围栏"有两个漏——
  // 先调用后寒暄时末块是散文，真调用被忽略；末围栏 JSON 坏了也不回退，尽管整段裸文本
  // 本身可能是合法调用。逐个试、第一个成形的胜出，fail-open 语义不变。
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/g)]
    .map((m) => m[1])
    .filter((s): s is string => s !== undefined)
    .reverse();
  const candidates = [...fenced, text.trim()];

  for (const candidate of candidates) {
    let value: unknown;
    try {value = JSON.parse(candidate);} catch {continue;}
    if (typeof value !== 'object' || value === null) {continue;}
    const call = (value as Record<string, unknown>)['call'];
    if (typeof call !== 'object' || call === null) {continue;}
    const { name, arguments: args } = call as Record<string, unknown>;
    if (typeof name !== 'string' || name === '') {continue;}
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {continue;}
    return { id: randomUUID(), name, arguments: (args ?? {}) as Record<string, unknown> };
  }
  return undefined;
}

/** 从文本里摘掉调用块本体，保留其余文字（模型多话时不至于把 JSON 留在窗口里）。 */
function stripCall(text: string): string {
  return text
    .replace(/```(?:json)?\s*\{[\s\S]*?"call"[\s\S]*?\}\s*```/g, '')
    .replace(/^\s*\{[\s\S]*?"call"[\s\S]*?\}\s*$/g, '')
    .trim();
}
