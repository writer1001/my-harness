/**
 * load.ts —— 把角色文件变成可用的 preset
 *
 * 名字到实体的通路：先做白名单校验挡住路径注入，读文件解析注释，校验形状，
 * 最后把名单里每个工具名经登记簿换成实例。任何一步失败都当场抛出——角色是装配
 * 的输入，装配出一个半坏的角色比装配失败更危险。
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ContextConfig, Tool } from '../types/index.js';
import { presetConfigSchema } from './schema.js';
import type { ToolProjectionOptions } from '../core/agent-loop/fold.js';
import type { ToolRegistry } from './registry.js';
import { parseJsonc } from '../utils/jsonc.js';
import { projectRoot } from '../utils/project-root.js';

export interface LoadPresetOptions<TCtx> {
  readonly registry: ToolRegistry<TCtx>;
  readonly context: TCtx;
  readonly presetDir?: string;   // profile 目录，默认 profiles/
}

export interface LoadedPreset {
  readonly name: string;
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly maxTurns?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
  readonly toolFreshTurns?: number;
  readonly toolProjection?: ToolProjectionOptions;
  readonly context?: ContextConfig;
}

export const DEFAULT_PRESET_DIR = 'profiles';

/**
 * 缺省角色目录锚项目根而不是 cwd：bench 每题在临时目录启动也要认得仓库里的角色库。
 * 从任意目录调 ./dsh 而丢角色，与"从任意目录调 ./dsh 而找不到配置"是同一类根锚点病。
 */

export async function loadPreset<TCtx>(
  name: string,
  options: LoadPresetOptions<TCtx>,
): Promise<LoadedPreset> {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(`Invalid preset name "${name}": only letters, digits, "-" and "_" are allowed`);
  }

  const path = resolve(options.presetDir ?? resolve(projectRoot(), DEFAULT_PRESET_DIR), `${name}.json`);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new Error(`Preset "${name}" not found at ${path}`);
  }

  let document: unknown;
  try {
    document = parseJsonc(raw);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Preset "${name}" contains invalid JSON: ${reason}`);
  }

  const parsed = presetConfigSchema.safeParse(document);
  if (!parsed.success) {
    throw new Error(`Preset "${name}" does not match the expected schema: ${parsed.error.message}`);
  }

  const tools = parsed.data.tools.map((toolName) =>
    options.registry.resolve(toolName, options.context),
  );

  const context = parsed.data.context === undefined
    ? undefined
    : {
        enabled: parsed.data.context.enabled ?? true,
        maxMessages: parsed.data.context.maxMessages,
        ...(parsed.data.context.maxChars !== undefined
          ? { maxChars: parsed.data.context.maxChars }
          : {}),
        keepRecent: parsed.data.context.keepRecent,
        ...(parsed.data.context.summarizePrompt !== undefined
          ? { summarizePrompt: parsed.data.context.summarizePrompt }
          : {}),
      };

  const projection = parsed.data.toolProjection;
  return {
    name,
    systemPrompt: parsed.data.systemPrompt,
    tools,
    ...(parsed.data.maxTurns !== undefined ? { maxTurns: parsed.data.maxTurns } : {}),
    ...(parsed.data.temperature !== undefined ? { temperature: parsed.data.temperature } : {}),
    ...(parsed.data.topP !== undefined ? { topP: parsed.data.topP } : {}),
    ...(parsed.data.maxTokens !== undefined ? { maxTokens: parsed.data.maxTokens } : {}),
    ...(parsed.data.toolFreshTurns !== undefined ? { toolFreshTurns: parsed.data.toolFreshTurns } : {}),
    ...(projection !== undefined ? { toolProjection: {
      ...(projection.costlyMultiplier !== undefined ? { costlyMultiplier: projection.costlyMultiplier } : {}),
      ...(projection.previewChars !== undefined ? { previewChars: projection.previewChars } : {}),
    } } : {}),
    ...(context !== undefined ? { context } : {}),
  };
}
