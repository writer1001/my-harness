/**
 * run.ts —— 面板内跑一轮任务（网页版 prompt）
 *
 * `dsh prompt` / `dsh continue` 的网页等价：现场装配 runtime → runAndRecord → 丢弃。
 * 面板不持长驻会话态，史实在 trace、每轮重放，所以与命令行永远一致，也不需要长连接。
 */
import { type TurnViewer } from '../cli/turn-view.js';
import { buildRuntime, runAndRecord } from '../app/runtime.js';
import { profileNames, type PanelContext } from './context.js';

export type RunOutcome = { readonly ok: true; readonly sessionId: string } | { readonly ok: false; readonly error: string };

/** 面板发起一轮任务时交下来的输入。 */
export interface RunTurnInput {
  readonly sessionId?: string;
  readonly profile?: string;
  readonly text: string;
}

/** 播报收集器：runAndRecord 要 TurnViewer，面板无终端可写——note 收集起来随响应报告。 */
function collectViewer(): TurnViewer & { readonly notes: readonly string[] } {
  const notes: string[] = [];
  return {
    notes,
    onEvent: () => {/* 面板不展示轮内过程；刷新后的 trace 就是全量事实 */},
    note: (text: string): void => {notes.push(text);},
    finish: () => {/* 总结行由页面刷新后的 run-head 承担 */},
  };
}

/**
 * 跑一轮任务 = `dsh prompt` / `dsh continue` 的网页等价：现场装配 runtime → runAndRecord → 丢弃。
 * 不持有长驻会话状态；事实记录于 trace，每轮重放，使面板与命令行行为一致。
 * 同会话并发双跑由路由层的忙碌集拦截（这里不管）；signal 来自请求断开，用户关页即弃本轮。
 */
export async function runTurn(
  ctx: PanelContext, o: RunTurnInput, signal?: AbortSignal,
): Promise<{ outcome: RunOutcome; notes: readonly string[] }> {
  const viewer = collectViewer();
  try {
    const runtime = await buildRuntime(ctx.config, {
      ...(o.sessionId !== undefined ? { restoreSessionId: o.sessionId } : {}),
      ...(o.profile !== undefined ? { profile: o.profile } : {}),
      ...(ctx.llm !== undefined ? { llm: ctx.llm } : {}),
      ...(ctx.presetDir !== undefined ? { presetDir: ctx.presetDir } : {}),
    });
    const result = await runAndRecord(runtime, o.text, viewer, undefined, signal);
    if (result.finishReason === 'error') {
      return { outcome: { ok: false, error: result.error ?? '运行失败（见 trace）' }, notes: viewer.notes };
    }
    if (result.finishReason === 'cancelled') {
      return { outcome: { ok: false, error: '本轮被取消（客户端已断开）' }, notes: viewer.notes };
    }
    return { outcome: { ok: true, sessionId: runtime.session.id }, notes: viewer.notes };
  } catch (error: unknown) {
    return { outcome: { ok: false, error: error instanceof Error ? error.message : String(error) }, notes: viewer.notes };
  }
}

/** profile 名清单（新会话运行的下拉项）；目录缺失回退 config.profile 单项。 */
export async function listProfiles(ctx: PanelContext): Promise<readonly string[]> {
  // 枚举口径住在 context.ts（与能力页共用）；这里只决定回退项：目录缺失时至少能跑当前角色。
  return profileNames(ctx, [ctx.config.profile]);
}
