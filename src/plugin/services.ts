/**
 * services.ts —— 交给外部插件的服务面
 *
 * 只有一个取回函数，这是刻意的窄。插件要文件读写、要浏览器、要缓存，都能在核心里再加，
 * 但每加一项就是把核心的一个内部能力变成**长期承诺**：将来想改它的签名或语义，就会波及
 * 不知多少个仓外插件。等真有第二个插件提出同类需求再扩，成本更低。
 *
 * 为什么不给裸 fetch：那样"插件能不能打内网"这个问题就没有统一答案了——每个插件自己决定
 * 是否跟随重定向、是否校验地址，而 SSRF 面恰恰最容易在这种各写一套的地方漏掉。走 HttpFetcher
 * 意味着插件自动继承逐跳校验、协议白名单、体积闸门与代理感知。
 *
 * 浏览器通道暂未开放：它的成本与失败面都比 HTTP 大一个量级，开放前先确认有真需求。
 */
import { proxyActiveFromEnv } from '../utils/net-error.js';
import { HttpFetcher } from '../implementations/fetcher/fetcher.js';
import type { ResolvedConfig } from '../config/loader.js';
import type { PluginFetchOptions, PluginFetchResult, PluginServices } from './sdk.js';

export interface CreateServicesOptions {
  /** 缓存是否可用（缺省关）：插件结果的缓存键策略由插件自己定，核心不猜。 */
  readonly cacheMs?: number;
}

/**
 * 按配置造一份插件服务面。
 * 代理感知与内置工具同一条推导：配置项写了代理，或进程环境里已有代理变量，都算"走代理"。
 */
export function createPluginServices(config: ResolvedConfig, _options: CreateServicesOptions = {}): PluginServices {
  const viaProxy = config.networkProxy !== undefined || proxyActiveFromEnv();
  const fetcher = new HttpFetcher({
    viaProxy,
    // 单次取回默认 20 秒：插件的挂钟仍由工具自己的 timeoutMs 与编排层兜底，这里只是内部节流。
    defaultTimeoutMs: 20_000,
  });

  return {
    async fetchText(url: string, options: PluginFetchOptions = {}): Promise<PluginFetchResult> {
      const result = await fetcher.fetch(url, {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.referer !== undefined ? { referer: options.referer } : {}),
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (!result.ok) {return { ok: false, error: result.error };}
      return {
        ok: true, status: result.status, body: result.body,
        finalUrl: result.finalUrl, contentType: result.contentType,
      };
    },
  };
}
