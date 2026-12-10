/**
 * arxiv 插件（第一个真实外部插件，也是论文任务的前置能力）
 *
 * 为什么选它验证契约：arxiv 是公开 Atom API，无鉴权、无访客墙、不需要浏览器，同时它是
 * 课纲要的论文任务的入口。更重要的是它只依赖插件 API 面（definePlugin / defineTool /
 * services.fetchText），不碰核心内部路径——这正是外部插件该有的形态。
 *
 * 取回走 services 而不是裸 fetch：SSRF 逐跳校验、协议白名单、体积闸门、代理传递都在核心
 * 一处定好了，插件不该各写一套。
 */
import { z } from 'zod';
import { load } from 'cheerio';
import { definePlugin, defineTool, parseArgs } from '../../src/plugin/sdk.js';

const searchParameters = z.object({
  query: z.string().min(2).describe('检索词。支持 arxiv 布尔语法：electron AND photonic、ti:attention、"language model"'),
  category: z.string().min(2).describe('arxiv 分类，如 cs.CL / cs.RO / cs.LG / math.NT'),
  max_results: z.number().int().min(1).max(30).default(8).optional()
    .describe('返回条数（默认 8，上限 30）'),
  sort: z.enum(['relevance', 'date']).default('date').optional()
    .describe('date=按提交时间倒序（追新用这个）；relevance=按相关度'),
});

interface Paper {
  readonly arxivId: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly published: string;
  readonly updated: string;
  readonly categories: readonly string[];
  readonly abstract: string;
  readonly pdfUrl: string;
}

/** arxiv 的 id 形如 http://arxiv.org/abs/2401.01234v1，取可引用的标识部分。 */
function paperId(rawId: string): string {
  const tail = rawId.split('/').pop() ?? rawId;
  return tail.replace(/v\d+$/, '');
}

/**
 * Atom XML → 条目数组。
 *
 * 用 xmlMode 解析而不是正则切：<title> 在 feed 与每条 entry 下都出现，正则很容易把站点
 * 自己的标题当成第一条论文的标题。空标题或空 id 的条目直接跳过（arxiv 偶尔插一条空 entry），
 * 一条脏数据不该让整次检索失败。
 */
function parseEntries(xml: string, limit: number): Paper[] {
  const $ = load(xml, { xmlMode: true });
  const papers: Paper[] = [];
  $('entry').each((_index, element) => {
    if (papers.length >= limit) {return false;}
    const rawId = $(element).find('id').first().text().trim();
    const title = $(element).find('title').first().text().replace(/\s+/g, ' ').trim();
    if (rawId === '' || title === '') {return;}
    const authors: string[] = [];
    $(element).find('author').find('name').each((_i, name) => {
      const text = $(name).text().trim();
      if (text !== '') {authors.push(text);}
    });
    const categories: string[] = [];
    $(element).find('category').each((_i, term) => {
      const value = $(term).attr('term');
      if (typeof value === 'string' && value !== '') {categories.push(value);}
    });
    let pdfUrl = '';
    $(element).find('link').each((_i, link) => {
      if ($(link).attr('title') === 'pdf') {pdfUrl = $(link).attr('href') ?? '';}
    });
    papers.push({
      arxivId: paperId(rawId),
      title,
      authors,
      published: $(element).find('published').first().text().trim().slice(0, 10),
      updated: $(element).find('updated').first().text().trim().slice(0, 10),
      categories,
      abstract: $(element).find('summary').first().text().replace(/\s+/g, ' ').trim(),
      pdfUrl,
    });
    return undefined;
  });
  return papers;
}

function buildUrl(query: string, category: string, limit: number, sort: 'relevance' | 'date'): string {
  const search = encodeURIComponent(`cat:${category} AND all:${query}`);
  const by = sort === 'date' ? 'submittedDate' : 'relevance';
  return `http://export.arxiv.org/api/query?search_query=${search}&start=0&max_results=${limit}&sortBy=${by}&sortOrder=descending`;
}

/** 排版给模型读：编号 + 标题 + 标识/日期/作者 + 分类 + 摘要（截断）+ PDF 链接。 */
function format(papers: readonly Paper[], query: string, category: string, sort: string): string {
  if (papers.length === 0) {
    return `[arxiv] "${query}"（${category}）没有命中。arxiv 对空结果与接口异常都回 HTTP 200，`
      + '所以这确实是没匹配到：换关键词、放宽分类，或去掉引号。';
  }
  const order = sort === 'date' ? '按提交日期倒序' : '按相关度';
  const lines = [`[arxiv] "${query}" 在 ${category} 下 ${papers.length} 条（${order}）`, ''];
  papers.forEach((p, i) => {
    const who = p.authors.length === 0 ? '未知'
      : p.authors.length <= 3 ? p.authors.join(', ')
        : `${p.authors.slice(0, 3).join(', ')} 等 ${p.authors.length} 人`;
    lines.push(`${i + 1}. ${p.title}`);
    lines.push(`   ${p.arxivId} · 提交 ${p.published}${p.updated !== p.published ? `（更新 ${p.updated}）` : ''} · ${who}`);
    if (p.categories.length > 0) {lines.push(`   分类: ${p.categories.slice(0, 4).join(', ')}`);}
    const abs = p.abstract.length > 400 ? `${p.abstract.slice(0, 400)}…` : p.abstract;
    lines.push(`   摘要: ${abs}`);
    if (p.pdfUrl !== '') {lines.push(`   PDF: ${p.pdfUrl}`);}
    lines.push('');
  });
  return lines.join('\n').trimEnd();
}

const searchTool = defineTool({
  name: 'arxiv-search',
  description:
    '在 arxiv 检索公开预印本，返回标题、作者、提交日期、分类、arxiv 标识、摘要与 PDF 链接。'
    + '写论文调研、找相关工作、追某个方向的新进展时用；要读正文请把返回的 PDF 链接交给 '
    + 'file-download 再用 document-read 提取。只覆盖 arxiv，不含 ACM/IEEE 闭源库。',
  parameters: searchParameters,
  timeoutMs: 60_000,
  async execute(args, context, services) {
    const parsed = parseArgs(searchParameters, args);
    if (!parsed.ok) {return parsed;}
    const { query, category, max_results = 8, sort = 'date' } = parsed.data;
    const result = await services.fetchText(buildUrl(query, category, max_results, sort), {
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
      referer: 'https://arxiv.org/',
      timeoutMs: 30_000,
    });
    if (!result.ok) {return { ok: false, error: `arxiv 接口取回失败：${result.error}` };}
    if (result.status !== 200) {return { ok: false, error: `arxiv 接口 HTTP ${result.status}` };}
    if (!result.body.includes('<entry>')) {
      // arxiv 出错时同样回 200，正文是一条 <error>。空结果与报错必须区分：否则模型会把
      // 接口异常读成"这个方向没有论文"——采集类工具最难查的那类静默失效。
      const errorText = /<error>([\s\S]*?)<\/error>/.exec(result.body)?.[1] ?? result.body.slice(0, 140);
      return { ok: false, error: `arxiv 返回错误而非条目：${errorText.replace(/\s+/g, ' ').trim().slice(0, 180)}` };
    }
    return { ok: true, data: format(parseEntries(result.body, max_results), query, category, sort) };
  },
});

export default definePlugin('arxiv', [
  { name: 'arxiv-search', create: searchTool },
]);
