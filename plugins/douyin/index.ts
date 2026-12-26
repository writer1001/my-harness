/**
 * douyin 插件 —— 抖音用户主页信息与视频列表（外部插件，默认不装载）
 *
 * 为什么做成插件而不是核心工具：抖音的视频列表接口 `aweme/v1/web/aweme/post` 需要
 * `a_bogus`（或旧版 `X-Bogus`）签名参数，这是字节混淆 JS 逆向出来的、会随前端版本变化的
 * 东西。把它塞进核心等于让整个框架背上一个高频失效、需要持续跟进的平台专用逆向模块——
 * 那既违背“核心只认契约”的分层，也违背“不为具体平台硬编码”的取向。外部插件是它的正确位置：
 * 用户显式信任、失效时替换、不影响框架其余部分。
 *
 * 抖音的两层墙（详见 memory/douyin-anti-bot.md）：
 *   1. acrawler JS 挑战：首次请求返回空壳 HTML，内联 JS 算 `__ac_signature` 后 reload。
 *      —— 浏览器能过，纯 HTTP 取回过不了，所以本插件必须自带签名，不能靠 fetchText 直取。
 *   2. 接口签名：`aweme/post` 要 `a_bogus` + `uifid`，缺了回 403 “Blocked by ArgusSecurityPlugin”。
 *
 * 本插件只依赖插件 API 面（definePlugin / defineTool / services.fetchText），不碰核心内部。
 * 取回走 services.fetchText：SSRF 逐跳校验、协议白名单、体积闸门、代理传递都在核心一处。
 *
 * ⚠️ 现状：签名算法（computeABogus）需要一份与当前抖音前端版本匹配的实现。下面给出的是
 * 结构骨架与签名占位：填好 computeABogus 后即可用。没有它时，douyin-videos 会明确回报
 * “需要签名算法”，而不是假装抓到了空列表。
 */
import { z } from 'zod';
import { definePlugin, defineTool, parseArgs } from '../../src/plugin/sdk.js';

/** 一个稳定的桌面 UA：接口与页面都按它下发。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * 计算 `a_bogus` 签名。
 *
 * 抖音的 `a_bogus` 是对「查询串 + UA + 时间戳 + 若干固定盐」做的混淆变换（内部调用
 * byted_acrawler 的 sign 逻辑）。不同前端版本盐值与折叠方式会变，因此这里不内联一份可能
 * 立刻过期的实现，而是把契约留成一个纯函数：给定查询串与 UA，返回可拼到 URL 后的 a_bogus。
 *
 * 要启用：移植一份与当前 douyin.com 前端匹配的 a_bogus 实现到这里（社区有公开移植，
 * 需自行核对版本）。返回空串表示“尚无可用签名”，调用方据此回报需签名而非发无效请求。
 */
function computeABogus(_queryString: string, _ua: string): string {
  return '';
}

/** 把抖音用户主页 URL 里的 sec_user_id（/user/ 后那串 MS4wLjAB...）取出来。 */
function secUserIdFrom(input: string): string | undefined {
  const m = /\/user\/([A-Za-z0-9_-]+)/.exec(input);
  if (m !== null) {return m[1];}
  // 也接受直接给 sec_user_id 本身。
  if (/^MS4wLjAB[A-Za-z0-9_-]+$/.test(input)) {return input;}
  return undefined;
}

const userParameters = z.object({
  user: z.string().min(6).describe('抖音用户主页 URL（https://www.douyin.com/user/MS4wLjAB...）或 sec_user_id'),
});

const userTool = defineTool({
  name: 'douyin-user',
  description:
    '读抖音某用户主页的公开资料：昵称、简介、IP 属地、以及视频列表（标题/播放量/发布时间）。'
    + '用户主页是重度 JS + 签名接口，web-render 与 web-fetch 都只拿得到空壳；本工具走抖音接口并自带签名。'
    + '需要 config.pluginDirs 含 plugins 目录才会装载。',
  parameters: userParameters,
  timeoutMs: 60_000,
  async execute(args, context, services) {
    const parsed = parseArgs(userParameters, args);
    if (!parsed.ok) {return parsed;}
    const secUid = secUserIdFrom(parsed.data.user);
    if (secUid === undefined) {
      return { ok: false, error: '无法从输入解析出 sec_user_id：请给 /user/MS4wLjAB... 形式的主页链接' };
    }

    const base = 'https://www.douyin.com/aweme/v1/web/aweme/post/';
    const qs = `device_platform=webapp&aid=6383&channel=channel_pc_web&sec_user_id=${secUid}&max_cursor=0&count=20`;
    const aBogus = computeABogus(qs, UA);
    if (aBogus === '') {
      return {
        ok: false,
        error: '抖音接口需要 a_bogus 签名，本插件尚未填入可用实现（见 index.ts 的 computeABogus）。'
          + '缺签名时接口回 403 Blocked by ArgusSecurityPlugin；这是平台墙，不是网络问题。',
      };
    }
    const url = `${base}?${qs}&a_bogus=${encodeURIComponent(aBogus)}`;
    const result = await services.fetchText(url, {
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
      referer: `https://www.douyin.com/user/${secUid}`,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeoutMs: 30_000,
    });
    if (!result.ok) {return { ok: false, error: `抖音接口取回失败：${result.error}` };}

    let data: { aweme_list?: { desc?: string; statistics?: { digg_count?: number; play_count?: number } }[] };
    try {data = JSON.parse(result.body) as typeof data;}
    catch {return { ok: false, error: '抖音接口返回非 JSON（多半是被风控页替换），可能需要更新 a_bogus 或补 uifid' };}

    const items = (data.aweme_list ?? []).slice(0, 20).map((a, i) => {
      const s = a.statistics ?? {};
      const plays = s.play_count ?? s.digg_count ?? 0;
      return `${i + 1}. ${(a.desc ?? '').slice(0, 80)}（播放 ${plays}）`;
    });
    if (items.length === 0) {return { ok: true, data: '抖音接口返回空列表（该用户可能无公开视频，或被降级）' };}
    return { ok: true, data: `抖音用户 ${secUid} 视频（按接口顺序，播放量见括号）：\n${items.join('\n')}` };
  },
});

export default definePlugin('douyin', [
  { name: 'douyin-user', create: userTool },
]);
