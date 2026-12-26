/**
 * finalize.ts —— 收束文案与长度截断的恢复策略
 *
 * 循环在"不能再自然收束"时向模型补一次不带工具的调用，或从长度截断里抢回已产出的正文。
 * 这里的文案与判据集中在一处，保证流式与非流式两条入口、以及压缩与 run 事件都使用同一句话。
 */
import { createAssistantMessage, createUserMessage } from './messages.js';
import type { Message } from '../../types/index.js';

/** 收束调用附带的指令：只讲现在该做什么，不复述题目——题目就在窗口里。 */
export const SALVAGE_DIRECTIVE = '工具阶段已结束。现在直接按原题要求的语言与格式给出你最有把握的完整答案，并简述关键依据；'
  + '不要写推理过程或冗长前言。确实无法完全确定时，给出证据最支持的候选并标明不确定之处。不要再请求工具。';

/** 空正文长度截断后的续写指令：提示模型缩短内部推演并直接产出下一步工具调用或答案。 */
export const LENGTH_RETRY_DIRECTIVE = '上一次回复达到了输出长度上限且没有产出正文。请压缩推理过程，直接给出下一步行动：'
  + '若仍需查证请立即发起一个工具调用；若证据已足够请直接输出简明答案。';

/** 正文为空且 finishReason=length 时允许立即续写的次数：超过即转入收束调用，防止反复烧光思考预算。 */
export const MAX_LENGTH_RETRIES = 1;

/** 把收束指令作为一条用户消息附在发送窗口末尾；finalizing 的轮次走同一条指令。 */
export function withFinalizeDirective(messages: readonly Message[], finalizing: boolean): readonly Message[] {
  return finalizing ? [...messages, createUserMessage(SALVAGE_DIRECTIVE)] : messages;
}

/** 流式中途断连但已吐出正文时，把这段正文作为纯文本助手消息落窗（不带工具调用）。 */
export function partialAssistantMessage(text: string): Message {
  return createAssistantMessage(text);
}
