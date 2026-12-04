/**
 * private-ip.ts —— 判断主机名是否指向本机/内网/保留地址
 *
 * SSRF 防护的地址判定。isPrivateHost 为纯函数（只判字面量）；
 * isPrivateTarget 额外做域名解析，把「域名 → IP」也纳入判定。
 * 局限：仍是「解析后判一次」，非完整防 DNS rebinding（请求时二次解析仍可调包）。
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, ''); // IPv6 主机名带方括号，先去壳

  if (host.includes(':')) {
    return host === '::1' || host === '::'
      || /^fe[89ab]/.test(host)
      || host.startsWith('fc')
      || host.startsWith('fd');
  }

  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0') {
    return true;
  }

  const parts = host.split('.');
  if (parts.length !== 4) {
    return false; // 非 IPv4 四段，交 DNS（内网域名由 isPrivateTarget 处理）
  }
  const nums = parts.map((part) => Number(part));
  const a = nums[0];
  const b = nums[1];
  if (a === undefined || b === undefined) {
    return false;
  }
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  return a === 127 || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254);
}

/**
 * 判定目标是否指向私有地址：先查字面量，域名则解析全部 IP 后逐一判。
 * 解析失败返回 false（交 fetch 报 DNS 错误）。
 */
export async function isPrivateTarget(hostname: string): Promise<boolean> {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateHost(bare)) {
    return true;
  }
  if (isIP(bare) !== 0) {
    return false; // 已是公网 IP 字面量，无需解析
  }
  try {
    const addresses = await lookup(bare, { all: true });
    return addresses.some((entry) => isPrivateHost(entry.address));
  } catch {
    return false;
  }
}
