/**
 * context.ts —— 面板的访问上下文与会话定位
 *
 * 面板所有数据出口都从这里取两样东西：PanelContext（trace 目录、白名单根、装配素材）
 * 与"会话 id → 轨迹文件路径"的定位闸门。
 *
 * 闸门为什么在这一层：面板的 id 来自 URL 段，解码后带 `..%2f` 就能越出 traceDir 读写任意
 * `.jsonl`。收口放在不可信入口，而不是改 `resolveTracePath`——那个函数同时服务命令行的
 * 按文件定位（`dsh trace show traces/x.jsonl`），路径形态在那里是合法用法。
 */
import { resolve, sep } from 'node:path';
import { type ResolvedConfig } from '../config/loader.js';
import { readTraceRecords, resolveTracePath, type TraceReadResult } from '../trace/reader.js';
import type { CacheConfig, LLMProvider } from '../types/index.js';

/** 面板运行所需的一切外部位置与装配素材（main 从 ResolvedConfig 组装；测试自造）。 */
export interface PanelContext {
  readonly traceDir: string;
  readonly root: string;       // /api/file 的白名单根（项目根）
  readonly cache: CacheConfig;
  readonly config: ResolvedConfig;   // 面板内跑任务（runTurn）要完整的装配配置
  readonly configPath: string;       // 设置界面的读/写目标（与启动时 loadConfig 同一路径）
  readonly presetDir?: string;       // profiles 目录（缺省 'profiles'，相对 root/进程）
  readonly llm?: LLMProvider;        // 测试注入：有则代替 config.llmProviders 建路由
}

/**
 * 面板只认"会话 id"这一种形态，不认路径。
 *
 * 为什么在这一层挡而不是改 `resolveTracePath`：那个函数同时服务命令行的按文件定位
 * （`dsh trace show traces/x.jsonl`），路径形态在那里是合法用法。而面板的 id 来自 URL 段，
 * 解码后带 `..` 就能越出 traceDir 读写任意 `.jsonl`——同一个参数在两个边界上职责不同，
 * 于是由不可信入口自己收口。这与文件路由"双闸作用在归一化后的落点"是同一条纪律。
 */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function sessionTracePath(ctx: PanelContext, sessionId: string): string | undefined {
  if (!SESSION_ID.test(sessionId)) {return undefined;}
  const target = resolveTracePath(sessionId, ctx.traceDir);
  return target.startsWith(`${resolve(ctx.traceDir)}${sep}`) ? target : undefined;
}

export async function readTraceFileSafe(ctx: PanelContext, sessionId: string): Promise<TraceReadResult | null> {
  const target = sessionTracePath(ctx, sessionId);
  if (target === undefined) {return null;}
  try {
    return await readTraceRecords(target);
  } catch {
    return null;
  }
}
