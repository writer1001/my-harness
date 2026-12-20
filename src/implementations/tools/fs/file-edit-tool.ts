/**
 * file-edit-tool.ts —— 就地修改项目内已有文件
 *
 * 为什么不用 file-write 就够了：整篇重写要求模型把整个文件复述一遍。它会漏、会顺手"整理"
 * 没让它改的部分，而且长文件的复述成本按整篇计。old_string 唯一匹配只传改动处，既省 token
 * 也把"我没打算改这几行"变成结构性保证——不匹配的片段根本没机会进结果。
 *
 * 与 file-write 的分工：新建与整体替换用 file-write（它接受空文件与任意覆盖），本工具只改
 * **已存在**的文件，目标不存在时报错并指向 file-write。允许"创建"会让空 old_string 的语义
 * 变得含糊，而那是最容易误清文件的组合。
 *
 * 凭据文件一律拒写：读侧的拉黑若不在写侧同样生效，模型就能借 old_string="" 之类的写法
 * 覆盖 config.json，那道限速带形同虚设。
 */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../../../types/index.js';
import { zodSchemaToToolParameters } from '../../../utils/zod-to-schema.js';
import { projectRoot } from '../../../utils/project-root.js';
import { safeRelativeFilename, withinRoot } from '../support/path-safety.js';
import { secretWriteNote } from '../support/secret-path.js';
import { applyPatch } from '../support/text-patch.js';
import { parseToolArgs } from '../support/tool-args.js';

/** 编辑目标文件的体积上限；全文读入内存后再修改，过大时拒绝以保护进程内存。 */
const MAX_EDIT_BYTES = 2 * 1024 * 1024;

export const fileEditParameters = z.object({
  filename: safeRelativeFilename('要修改的项目内相对路径，如 "src/config/loader.ts" 或 "output/text/notes.md"'),
  mode: z.enum(['replace', 'append', 'multi-replace']).default('replace').optional()
    .describe('replace=按 old_string 唯一匹配后替换（默认）；append=在文件末尾追加内容；multi-replace=一次提交多个替换对，原子应用（任一处不唯一即整体失败，文件不动）'),
  old_string: z.string().optional()
    .describe('replace 必填：文件里现有的、要替换掉的片段。必须逐字照抄（含缩进与空行），且在全文唯一'),
  new_string: z.string().describe('replace 的新内容（传空串即删除该片段）；append 时要追加的内容；multi-replace 不用'),
  patches: z.array(z.object({
    old_string: z.string().min(1).describe('要替换掉的片段，逐字照抄且全文唯一'),
    new_string: z.string().describe('替换后的内容'),
  })).min(1).max(10).optional()
    .describe('multi-replace 必填：一次提交多个替换对（最多 10 处）。长文件多处修改用它，省轮次；'
      + '原子应用：任一处命中 0 次或多次，整体失败且文件一字不动'),
});

export type FileEditArgs = z.infer<typeof fileEditParameters>;

export interface FileEditToolOptions {
  readonly root?: string;
  readonly maxEditBytes?: number;
}

export class FileEditTool implements Tool {
  readonly name = 'file-edit';
  readonly description =
    '就地修改项目内**已存在**的文本文件。三种用法：mode=replace 给 old_string（从文件里逐字复制来的一小段，'
    + '必须全文唯一）与 new_string；mode=append 只给 new_string，往末尾追加；'
    + 'mode=multi-replace 给 patches 数组（多处修改一次提交，原子应用，任一处不唯一即整体失败）。'
    + '比 file-write 整篇重写安全得多——没让你改的行不会被动过。长文件多处修改用 multi-replace 省轮次。'
    + '纪律：改任何文件前先 file-read 看到当前内容，old_string 要照抄而不是凭记忆写；'
    + '命中 0 次或多次都会失败并告诉你原因（后者需扩大 old_string 范围）。新建文件请用 file-write。';
  readonly parameters: JSONSchema = zodSchemaToToolParameters(fileEditParameters);
  /** 只读改写一个小文件，正常在毫秒级；上限留足磁盘抖动余量。 */
  readonly timeoutMs = 30_000;

  private readonly root: string;
  private readonly maxEditBytes: number;

  constructor(options: FileEditToolOptions = {}) {
    this.root = options.root ?? projectRoot();
    this.maxEditBytes = options.maxEditBytes ?? MAX_EDIT_BYTES;
  }

  async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
    const parsed = parseToolArgs(fileEditParameters, args);
    if (!parsed.ok) {return parsed;}
    const { filename, mode = 'replace', old_string: oldString, new_string: newString, patches } = parsed.data;

    const loc = withinRoot(this.root, filename);
    if (!loc.ok) {return loc;}
    const secret = secretWriteNote(filename);
    if (secret !== undefined) {return { ok: false, error: secret };}

    try {
      const info = await stat(loc.target).catch(() => undefined);
      if (info === undefined) {
        return { ok: false, error: `文件不存在：${filename}（新建请用 file-write）` };
      }
      if (!info.isFile()) {return { ok: false, error: `目标不是文件：${filename}` };}
      if (info.size > this.maxEditBytes) {
        return {
          ok: false,
          error: `文件过大（${(info.size / 1024 / 1024).toFixed(1)}MB > ${Math.round(this.maxEditBytes / 1024 / 1024)}MB），拒绝整读改写：${filename}`,
        };
      }

      const original = await readFile(loc.target, 'utf8');
      const patch = applyPatch(original, {
        mode,
        ...(oldString !== undefined ? { oldString } : {}),
        newString,
        ...(patches !== undefined
          ? { patches: patches.map((p) => ({ oldString: p.old_string, newString: p.new_string })) }
          : {}),
      });
      if (!patch.ok) {return patch;}

      await writeFile(loc.target, patch.text, 'utf8');
      return { ok: true, data: `${filename}：${patch.report}` };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `File Error: ${reason}` };
    }
  }
}
