/**
 * store.ts —— AGENTS.md 通用工程德性的提取
 *
 * 为什么单独一层：AGENTS.md 是"给 AI 编辑器读的仓库约定"，全文 300+ 行里混着两类内容——
 * 通用工程德性（输出纪律、注释风格、不许编造）与仓库开发专属（目录结构、构建命令）。
 * 运行时模型不开发本仓，后者对它是噪音；前者才是它该遵守的。这个模块只做"挑出来"，
 * 不做"注入"——注入发生在 runtime 装配系统提示时。
 *
 * 提取是纯函数：给定 markdown 文本，返回按节切好的正文。不读盘、不写盘、不依赖时钟，
 * 因此可以完全用字符串进出参测干净。读盘、长度截断与拼装都在 runtime 侧。
 */

/** 要提取的节标题（按此顺序输出；缺失的节跳过，不报错）。 */
const TARGET_SECTIONS: readonly string[] = [
  'Documentation style',
  'Comment convention',
];

/** 节标题的 markdown 形态（## 开头）。 */
const SECTION_HEADING = /^##\s+(.+?)\s*$/;

/** 一节提取结果：标题 + 去掉尾部空行的正文。 */
export interface AgentsMdSection {
  readonly title: string;
  readonly body: string;
}

/** 正在累积的节草稿：标题与尚未合并的正文行。 */
interface SectionDraft {
  readonly title: string;
  readonly body: string[];
}

/**
 * 从 AGENTS.md 文本里按 {@link TARGET_SECTIONS} 提取节，保持文件内顺序。
 * 缺失的节跳过；一节都没有时返回空数组。
 */
export function extractAgentsMdSections(text: string): AgentsMdSection[] {
  const lines = text.split('\n');
  const collected: AgentsMdSection[] = [];
  let current: SectionDraft | undefined;

  const flush = (): void => {
    if (current === undefined) {return;}
    const body = current.body.join('\n').replace(/\n+$/, '').trim();
    if (body !== '') {collected.push({ title: current.title, body });}
    current = undefined;
  };

  for (const line of lines) {
    const heading = SECTION_HEADING.exec(line);
    if (heading !== null) {
      flush();
      const title = heading[1] ?? '';
      current = TARGET_SECTIONS.includes(title) ? { title, body: [] } : undefined;
      continue;
    }
    // 遇到下一个一级标题（# 开头）也结束当前节——防止 ## 节吞掉后面的 # 节。
    if (/^#\s/.test(line)) {flush(); continue;}
    if (current !== undefined) {current.body.push(line);}
  }
  flush();
  return collected;
}
