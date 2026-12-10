/**
 * memory-write-tool.ts —— 让模型把跨会话有用的结论写进长期记忆
 *
 * 这是 memory 层唯一的写入口。为什么不给它复用 file-write：记忆条目的形状（标题 + 何时看 +
 * 正文）是索引能用的前提，交给 file-write 就会写出各种形状，索引只能显示文件名；另外写入口
 * 集中在一处，才能保证所有内容都落在记忆目录里，不会散到项目各处变成无人认领的文件。
 *
 * 工具描述里的"记什么 / 不记什么"不是客套话：模型倾向于把一切结论都存下来，几轮之后索引
 * 就会被一次性的事实塞满，真正有价值的站点怪癖反而被挤出预算。所以判据要写在脸上。
 *
 * 泄密风险由使用者承担并在此明说：记忆目录默认进版本库（它是知识资产），所以绝不把密钥、
 * token、cookie 值写进正文——需要指路时写"凭据在 config.json 的 search.apiKey"这种位置描述。
 */
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { MemoryStore, type WriteMode } from '../../memory/store.js';
import { parseToolArgs } from '../support/tool-args.js';

export const memoryWriteParameters = z.object({
  name: z.string().min(2).max(80).describe('条目标识（同一主题请复用同一个 name，才能 append/update 到同一文件）'),
  title: z.string().min(2).max(120).describe('一句话标题，会出现在系统提示的记忆索引里'),
  when: z.string().max(160).optional()
    .describe('何时该重读这条（写给未来的自己：什么任务、什么站点、什么报错时）。不填则索引只显标题'),
  body: z.string().min(2).describe('正文 markdown。写结论与依据，不要粘贴大段原文'),
  mode: z.enum(['new', 'append', 'update']).default('new').optional()
    .describe('new=新建（已存在则报错）；append=在末尾补充；update=整篇替换正文'),
});

export type MemoryWriteArgs = z.infer<typeof memoryWriteParameters>;

export interface MemoryWriteToolOptions {
  readonly store: MemoryStore;
}

/** 记忆清单的对外观测面：装配层据此在收尾时提示"这轮没写记忆"，用结构判断识别而非 instanceof。 */
export interface MemoryUsage {
  writtenCount(): number;
}

export function isMemoryStore(tool: Tool): tool is Tool & MemoryUsage {
  return tool.name === 'memory-write' && 'writtenCount' in tool;
}

export class MemoryWriteTool implements Tool, MemoryUsage {
  readonly name = 'memory-write';
  readonly description =
    '把**跨会话仍然有用**的结论写进长期记忆（下次运行时会以索引形式出现在你的系统提示里）。\n'
    + '该记：验证过的方法与参数（某站点的可用接口、有效选择器、必须携带的头）、踩过的坑与绕法、'
    + '用户对格式/语言/风格的明确偏好、项目里既有的约定与位置。\n'
    + '不该记：一次性的事实（"本次搜到 3 篇论文"）、能随手重查的东西、大段原文、任何密钥或 cookie 值'
    + '（记忆目录会进版本库，最多写"凭据在 config.json 的 search.apiKey"这类位置描述）。\n'
    + '一条一个主题，正文写结论与依据。同主题请用同一 name 做 append/update，不要另开一条。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(memoryWriteParameters);
  readonly timeoutMs = 20_000;

  private readonly store: MemoryStore;
  private written = 0;

  constructor(options: MemoryWriteToolOptions) {
    this.store = options.store;
  }

  writtenCount(): number {return this.written;}

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(memoryWriteParameters, args);
    if (!parsed.ok) {return parsed;}
    const { name, title, when = '', body, mode = 'new' } = parsed.data as
      { name: string; title: string; when?: string; body: string; mode: WriteMode };

    const result = await this.store.write({ name, title, when, body, mode });
    if (!result.ok) {return { ok: false, error: result.error };}

    this.written += 1;
    const verb = mode === 'append' ? '已补充' : mode === 'update' ? '已整篇替换' : result.created ? '已新建' : '已更新';
    return {
      ok: true,
      data: `${verb}记忆 ${result.file}（当前共 ${result.entries} 条）。`
        + '索引会在下次装配时更新，本轮的系统提示里看不到它——需要时直接 file-read 该文件。',
    };
  }
}
