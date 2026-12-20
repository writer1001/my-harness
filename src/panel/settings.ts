/**
 * settings.ts —— 配置页：config.json 的显示与局部回写
 *
 * 保存是逐字段局部改写：先全部校验，任一非法就整单拒绝；未触碰的字节（注释、键序、密钥）
 * 原样不动。凭据只显示末几位，回写也只接受掩码位之外的改动。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { applyEdits, modify } from 'jsonc-parser';
import { parseJsonc } from '../utils/jsonc.js';
import { bytesToMb, hoursToMs, mbToBytes, msToHours, type ResolvedConfig } from '../config/loader.js';
import type { CacheConfig } from '../types/index.js';
import type { PanelContext } from './context.js';

/** 面板侧对 config.cache 块的人用单位视图（小时/MB；运行态换算见 recomputeCacheConfig）。 */
export interface CacheSettingsView {
  readonly enabled: boolean;
  readonly ttlHours: number;
  readonly maxEntries: number;
  readonly maxMb: number;
  readonly dir: string;
}

/** 把表单值同步进运行态 CacheConfig（与 loader 同换算；dir 不热改）。 */
export function recomputeCacheConfig(base: CacheConfig, v: Record<string, string | number | boolean>): CacheConfig {
  return {
    ...base,
    ...(v['enabled'] !== undefined ? { enabled: v['enabled'] === true || v['enabled'] === 'true' } : {}),
    ...(v['ttlHours'] !== undefined ? { ttlMs: hoursToMs(Number(v['ttlHours'])) } : {}),
    ...(v['maxEntries'] !== undefined ? { maxEntries: Number(v['maxEntries']) } : {}),
    ...(v['maxMb'] !== undefined ? { maxBytes: mbToBytes(Number(v['maxMb'])) } : {}),
  };
}

export interface ProviderView {
  readonly type: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly keyMask: string;   // 密钥永不过线明文：面板只显示末四位
  readonly vision: boolean;
  readonly tools: boolean;    // 原生函数调用能力；false = 装配时套文本协议兜底
  readonly cacheControl: boolean;  // Anthropic 显式缓存断点（D2）
}

/** 默认值块的视图。 */
interface DefaultsView {
  readonly maxTurns: number;
  readonly temperature: number;
  readonly topP: number;
  readonly maxTokens: number;
  readonly toolFreshTurns: number;
  readonly toolTimeoutMs: number;
  readonly maxParallelTools: number;
}

/** 爬取行为块的视图。 */
interface CrawlView {
  readonly robots: string;
  readonly cookiesPath: string;
  readonly session: boolean;
}

/** 网络出口块的视图。 */
interface NetworkView {
  readonly proxy: string;
}

/** trace 行为块的视图。 */
interface TraceView {
  readonly autoTitle: boolean;
}

export interface ConfigView {
  readonly providers: readonly ProviderView[];
  readonly defaults: DefaultsView;
  readonly crawl: CrawlView;
  readonly network: NetworkView;
  readonly trace: TraceView;
  readonly cache: CacheSettingsView;
  readonly profile: string;
  readonly traceDir: string;
}

/**
 * 密钥只露末四位，且只在密钥本身长到"露出来不构成泄漏"时露（导出供单测钉住这条边界）。
 * 原先无条件 slice(-4)：一把 4 字符的 key 会被显示成 "••••abcd"，即全文明文。
 */
export function maskKey(key: string): string {
  if (key === '') {return '（未配）';}
  return key.length > 8 ? `••••${key.slice(-4)}` : '••••';
}

/** 原文件值优先、缺字段回退已解析配置——设置页展示的即"当前生效"。 */
export async function configView(ctx: PanelContext): Promise<ConfigView> {
  let raw: Record<string, unknown> = {};
  try {
    const doc: unknown = parseJsonc(await readFile(ctx.configPath, 'utf8'));
    if (typeof doc === 'object' && doc !== null) {raw = doc as Record<string, unknown>;}
  } catch {/* 不可读时全走已解析值 */}
  const group = (key: string): Record<string, unknown> => {
    const v = raw[key];
    return typeof v === 'object' && v !== null ? v as Record<string, unknown> : {};
  };
  const num = (v: unknown, fallback: number): number => typeof v === 'number' ? v : fallback;
  const rd = group('defaults');
  const rc = group('cache');
  const rcr = group('crawl');
  const rn = group('network');
  const rt = group('trace');
  const d = ctx.config.defaults;
  const rawProviders = Array.isArray(raw['llmProviders'])
    ? raw['llmProviders'] as Array<Record<string, unknown>>
    : [];
  return {
    providers: rawProviders.length > 0
      ? rawProviders.map((p) => ({
        type: String(p['type'] ?? ''), baseUrl: String(p['baseUrl'] ?? ''), model: String(p['model'] ?? ''),
        keyMask: maskKey(typeof p['apiKey'] === 'string' ? p['apiKey'] : ''), vision: p['supportsVision'] === true,
        tools: p['supportsTools'] !== false, cacheControl: p['cacheControl'] === true,
      }))
      : ctx.config.llmProviders.map((p) => ({
        type: p.type, baseUrl: p.baseUrl, model: p.model, keyMask: maskKey(p.apiKey), vision: p.supportsVision,
        tools: p.supportsTools, cacheControl: p.cacheControl,
      })),
    defaults: {
      maxTurns: num(rd['maxTurns'], d.maxTurns), temperature: num(rd['temperature'], d.temperature),
      topP: num(rd['topP'], d.topP), maxTokens: num(rd['maxTokens'], d.maxTokens),
      toolFreshTurns: num(rd['toolFreshTurns'], d.toolFreshTurns),
      toolTimeoutMs: num(rd['toolTimeoutMs'], d.toolTimeoutMs),
      maxParallelTools: num(rd['maxParallelTools'], d.maxParallelTools),
    },
    crawl: {
      robots: typeof rcr['robots'] === 'string' ? rcr['robots'] : ctx.config.crawlRobots,
      cookiesPath: typeof rcr['cookiesPath'] === 'string' ? rcr['cookiesPath'] : ctx.config.crawlCookiesPath ?? '',
      session: typeof rcr['session'] === 'boolean' ? rcr['session'] : ctx.config.crawlSession,
    },
    trace: { autoTitle: typeof rt['autoTitle'] === 'boolean' ? rt['autoTitle'] : ctx.config.traceAutoTitle },
    network: { proxy: typeof rn['proxy'] === 'string' ? rn['proxy'] : ctx.config.networkProxy ?? '' },
    cache: {
      enabled: typeof rc['enabled'] === 'boolean' ? rc['enabled'] : ctx.cache.enabled,
      ttlHours: num(rc['ttlHours'], msToHours(ctx.cache.ttlMs)),
      maxEntries: num(rc['maxEntries'], ctx.cache.maxEntries),
      maxMb: num(rc['maxMb'], bytesToMb(ctx.cache.maxBytes)),
      dir: typeof rc['dir'] === 'string' ? rc['dir'] : ctx.cache.dir,
    },
    profile: typeof raw['profile'] === 'string' ? raw['profile'] : ctx.config.profile,
    traceDir: typeof raw['traceDir'] === 'string' ? raw['traceDir'] : ctx.traceDir,
  };
}

/** 可写字段白名单与校验（与 config/schema 同规：面板写出去的值下次加载必须合法）。 */
type Validator = (raw: string | undefined) => { ok: true; value: string | number | boolean } | { ok: false; error: string };

const int = (min: number, label: string): Validator => (raw) => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min ? { ok: true, value: n } : { ok: false, error: `${label} 需为 ≥${min} 的整数` };
};

const float = (min: number, label: string): Validator => (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? { ok: true, value: n } : { ok: false, error: `${label} 需为 ≥${min} 的数字` };
};

const text = (required: boolean, label: string): Validator => (raw) => {
  const v = (raw ?? '').trim();
  return v === '' ? (required ? { ok: false, error: `${label} 不能为空` } : { ok: true, value: v }) : { ok: true, value: v };
};

const bool: Validator = (raw) => ({ ok: true, value: raw === 'true' });

const oneOf = (...allow: string[]): Validator => (raw) => {
  const v = raw ?? '';
  return allow.includes(v) ? { ok: true, value: v } : { ok: false, error: `只能为 ${allow.join('/')}` };
};

/** 代理串：空=删除该键（直连）；非空必须是 http(s) 绝对 URL——与 config/schema 同规。 */
const proxyUrl: Validator = (raw) => {
  const v = (raw ?? '').trim();
  if (v === '') {return { ok: true, value: v };}
  if (!URL.canParse(v)) {return { ok: false, error: 'proxy 需为绝对 URL' };}
  const protocol = new URL(v).protocol;
  return protocol === 'http:' || protocol === 'https:'
    ? { ok: true, value: v }
    : { ok: false, error: 'proxy 只支持 http:// 或 https://（socks 不被 Node fetch 支持）' };
};

const FIELD_RULES: Readonly<Record<string, Validator>> = {
  'defaults.maxTurns': int(1, 'maxTurns'),
  'defaults.temperature': float(0, 'temperature'),
  'defaults.topP': float(0, 'topP'),
  'defaults.maxTokens': int(1, 'maxTokens'),
  'defaults.toolFreshTurns': int(0, 'toolFreshTurns'),
  'defaults.toolTimeoutMs': int(0, 'toolTimeoutMs'),
  'defaults.maxParallelTools': int(1, 'maxParallelTools'),
  'crawl.robots': oneOf('respect', 'ignore'),
  'crawl.cookiesPath': text(false, 'cookiesPath'),
  'crawl.session': bool,
  'network.proxy': proxyUrl,
  'trace.autoTitle': bool,
  'cache.enabled': bool,
  'cache.ttlHours': float(0.01, 'ttlHours'),
  'cache.maxEntries': int(1, 'maxEntries'),
  'cache.maxMb': float(0.01, 'maxMb'),
  'cache.dir': text(true, 'dir'),
  'profile': text(true, 'profile'),
  'traceDir': text(true, 'traceDir'),
};

export interface ConfigPatchItem { readonly path: string; readonly value: string | number | boolean }

/** 面板上"清空即不配"的可选字符串字段：空写要删键而非写入空串。 */
const DELETE_ON_EMPTY = new Set(['crawl.cookiesPath', 'network.proxy']);

/**
 * jsonc modify **逐字段局部修补**回写：未触字段（含注释/键序/密钥）逐字节不动。
 * 先全部校验后写盘（任一非法 → 整单拒，不留半套修改）。
 * 参数只取 configPath：写配置不需要整个面板上下文，收窄后单测能直接递一个路径。
 */
export async function saveConfig(
  ctx: Pick<PanelContext, 'configPath'>, form: Record<string, string>,
): Promise<{ ok: true; patched: readonly ConfigPatchItem[] } | { ok: false; error: string }> {
  const patched: ConfigPatchItem[] = [];
  for (const [field, rule] of Object.entries(FIELD_RULES)) {
    if (!(field in form)) {continue;}
    const r = rule(form[field]);
    if (!r.ok) {return { ok: false, error: `${field}：${r.error}` };}
    patched.push({ path: field, value: r.value });
  }
  if (patched.length === 0) {return { ok: false, error: '没有可保存的字段' };}
  let textDoc: string;
  try {textDoc = await readFile(ctx.configPath, 'utf8');}
  catch {return { ok: false, error: '配置文件不可读' };}
  const original = textDoc;
  const formatting = { eol: textDoc.includes('\r\n') ? '\r\n' : '\n', insertSpaces: true, tabSize: 2 };
  for (const item of patched) {
    // 空写 = 删键（这些字段 schema 是 min(1).optional()，写空串下次加载必爆）。
    const value = item.value === '' && DELETE_ON_EMPTY.has(item.path) ? undefined : item.value;
    const edits = modify(textDoc, item.path.split('.'), value, { formattingOptions: formatting });
    if (edits.length === 0) {return { ok: false, error: `无法定位配置项 ${item.path}` };}
    textDoc = applyEdits(textDoc, edits);
    // 子键删完后的空对象要一并抹掉：给用户留个 "network": {} 是噪声，也是一次无意义的 diff。
    // 只处理两段式路径：第一段才是父键（单段顶层键本身就是被删对象）。
    const [parentKey, leafKey] = item.path.split('.');
    if (value === undefined && leafKey !== undefined && parentKey !== undefined) {
      const doc: unknown = parseJsonc(textDoc);
      const parent = typeof doc === 'object' && doc !== null
        ? (doc as Record<string, unknown>)[parentKey]
        : undefined;
      if (typeof parent === 'object' && parent !== null && Object.keys(parent).length === 0) {
        textDoc = applyEdits(textDoc, modify(textDoc, [parentKey], undefined, { formattingOptions: formatting }));
      }
    }
  }
  await writeFile(ctx.configPath, restoreTrailingNotes(original, textDoc), 'utf8');
  return { ok: true, patched };
}

/**
 * 把被新增键挤跑的行尾注释归位。
 *
 * jsonc 在对象末尾插新键时，以"最后一个属性的行尾"为插入点，于是原本属于末键的
 * `// 说明` 会被顶到新键（或它的收尾括号）后面——值与语法都对，读起来却成了张冠李戴。
 * 面板是用户改配置的主入口，注释错位会逐次累积，因此插完就把它贴回原键行。
 * 只处理"键行→行尾注释"这一形态；注释本就在位则不动。
 */
function restoreTrailingNotes(before: string, after: string): string {
  const bl = before.split(/\r?\n/);
  const al = after.split(/\r?\n/);
  const eol = after.includes('\r\n') ? '\r\n' : '\n';
  const notes: Array<{ key: string; note: string }> = [];
  for (const line of bl) {
    const m = /^\s*"([^"]+)".*\S\s+(\/\/.*)$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) {notes.push({ key: m[1], note: m[2] });}
  }
  if (notes.length === 0) {return after;}
  for (const { key, note } of notes) {
    const keyIdx = al.findIndex((l) => l.trimStart().startsWith(`"${key}"`));
    if (keyIdx < 0 || al[keyIdx]?.includes(note) === true) {continue;}
    const drift = al.findIndex((l) => l.includes(note));
    if (drift < 0) {continue;}
    al[drift] = (al[drift] ?? '').replace(/\s*\/\/.*$/, '');
    al[keyIdx] = `${(al[keyIdx] ?? '').trimEnd()}  ${note}`;
  }
  return al.join(eol);
}

/**
 * 运行态热同步：能安全就地生效的立即生效（defaults/trace/crawl/cache/network.proxy 换算/新会话默认 profile）；
 * traceDir 与 cache.dir 改的是"目录位置"——正在浏览的页与已建索引会错位，标注重启生效。
 * network.proxy 就地只作用于浏览器与外部下载器（装配时传参）；全局 fetch 认的是进程启动前的
 * 环境变量，改完需重启面板才能作于 web-fetch 一类（UI 已标注）。
 */
export function applyLiveConfig(ctx: PanelContext, patched: readonly ConfigPatchItem[]): PanelContext {
  let cache = ctx.cache;
  let defaults = ctx.config.defaults;
  let config: ResolvedConfig = ctx.config;
  let traceAutoTitle = ctx.config.traceAutoTitle;
  let crawlRobots = ctx.config.crawlRobots;
  let crawlCookiesPath = ctx.config.crawlCookiesPath;
  let crawlSession = ctx.config.crawlSession;
  let networkProxy = ctx.config.networkProxy;
  for (const { path, value } of patched) {
    const v = String(value);
    if (path.startsWith('defaults.')) {
      const key = path.slice('defaults.'.length) as keyof typeof defaults;
      defaults = { ...defaults, [key]: Number(value) };
    } else if (path === 'trace.autoTitle') {traceAutoTitle = value === true;}
    else if (path === 'crawl.robots') {crawlRobots = v === 'ignore' ? 'ignore' : 'respect';}
    else if (path === 'crawl.cookiesPath') {crawlCookiesPath = v === '' ? undefined : v;}
    else if (path === 'crawl.session') {crawlSession = value === true;}
    else if (path === 'network.proxy') {networkProxy = v === '' ? undefined : v;}
    else if (path === 'profile') {config = { ...config, profile: v };}
    else if (path.startsWith('cache.')) {
      cache = recomputeCacheConfig(cache, { [path.slice('cache.'.length)]: value });
    }
  }
  // 可清除的键要先摘再装：条件展开遇到 undefined 时，旧值会从 ...config 里活着下来，
  // 于是"面板清空了但本轮仍然带着它"——写盘与内存态说谎，直到重启才对齐。
  const { crawlCookiesPath: staleCookies, networkProxy: staleProxy, ...fixed } = config;
  void staleCookies; void staleProxy;
  config = { ...fixed, defaults, traceAutoTitle, crawlRobots, crawlSession,
    ...(crawlCookiesPath !== undefined ? { crawlCookiesPath } : {}),
    ...(networkProxy !== undefined ? { networkProxy } : {}) };
  return { ...ctx, config, cache };
}
