/**
 * private-ip.ts —— 判断主机名是否指向本机或内网
 *
 * SSRF 防护的地址判定，供 safe-fetch 在每一跳请求前调用。isPrivateHost 是纯函数，只看主机名的
 * 字面形式；isPrivateTarget 是完整判定，域名先解析成全部地址再逐一判，解析失败时报"不私有"，
 * 让请求自己把 DNS 错误抛给用户。
 *
 * 覆盖面：IPv4 拦常见保留与内网段（127/8、10/8、172.16/12、192.168/16、169.254/16、
 * 100.64/10、0/8）；IPv6 拦回环、未指定、链路局部与唯一本地段。IPv6 必须**展开成组再判**而不是
 * 看字符串前缀：`::ffff:127.0.0.1` 这类内嵌 IPv4 的写法（点分、十六进制段、全展开三种形式）
 * 前缀看起来是公网，实际连的就是回环——换皮绕过曾在评审中被点名。隧道封装同样拆回 v4 再判：
 * 6to4 把 v4 编在第二三段，Teredo 的服务端地址在第三四段、客户端地址取反存在第五六段。
 * 仍未覆盖的是域名重绑的二次解析窗口，见架构文档技术债。
 *
 * 已知局限：仍是"解析一次、判一次"。判定与真正建连之间域名可以再解析（rebinding 窗口），
 * 完整防法要接管 socket 层连接；本模块按 HTTP 客户端可达的粒度设防。
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * IPv4 点分形式的保留段判定。四段以外（`127.1`、八进制这类缩写）一律返回 false：
 * 它们不是合法点分形式，会经 isPrivateTarget 的 DNS 路径由系统规整成标准形式后再判。
 * 100.64/10 是运营商级 NAT，云主机的元数据服务常藏身其中；0/8 在 Linux 上语义偏本机。
 */
function isReservedV4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) {return false;}
  const nums = parts.map((part) => Number(part));
  const a = nums[0];
  const b = nums[1];
  if (a === undefined || b === undefined) {return false;}
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {return false;}
  return a === 127 || a === 10 || a === 0
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
}

/**
 * 把 IPv6 字面量展开成 8 个 16 位组。支持 `::` 压缩、末尾混合点分 IPv4
 * （`::ffff:127.0.0.1` 与 `::127.0.0.1`）与 zone 编号之外的标准写法；非法形式返回 undefined
 * （交 DNS 或 fetch 报错，不猜）。
 */
function v6Groups(host: string): readonly number[] | undefined {
  let head = host;
  const tail: number[] = [];
  const mixed = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(head);
  if (mixed !== null) {
    const octets = (mixed[1] ?? '').split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {return undefined;}
    const [o0, o1, o2, o3] = octets;
    if (o0 === undefined || o1 === undefined || o2 === undefined || o3 === undefined) {return undefined;}
    tail.push((o0 << 8) | o1, (o2 << 8) | o3);
    head = head.slice(0, mixed.index);          // 剩下列分隔符的冒号
    if (head.endsWith(':')) {head = head.slice(0, -1);}
    if (head === ':') {head = '::';}           // `::` + 点分：剥掉分隔符后剩下的正是压缩记号
  }
  const parse = (segment: string): number[] | undefined => {
    if (segment === '') {return [];}
    const out: number[] = [];
    for (const group of segment.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) {return undefined;}
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const splits = head.split('::');
  if (splits.length > 2) {return undefined;}
  const front = parse(splits[0] ?? '');
  if (front === undefined) {return undefined;}
  if (splits.length === 1) {
    return front.length + tail.length === 8 ? [...front, ...tail] : undefined;
  }
  const back = parse(splits[1] ?? '');
  if (back === undefined) {return undefined;}
  const fill = 8 - front.length - back.length - tail.length;
  if (fill < 0) {return undefined;}
  return [...front, ...new Array<number>(fill).fill(0), ...back, ...tail];
}

/**
 * 从一个展开好的 IPv6 里拆出全部内嵌的 IPv4，可能不止一个：映射地址与早期兼容格式各一个；
 * 6to4（2002:xxxx:xxxx::）的 v4 在第二三段；Teredo（2001:0::/32）的服务端地址在第三四段，
 * 客户端地址**按位取反**存在第五六段——两个都得拆，否则攻击者挑哪段藏内网就绕哪段。
 * 任何一个拆出的 v4 落在保留段即判私有——宁可误拦隧道合法用户，不可漏过换皮回环。
 */
function embeddedV4s(groups: readonly number[]): readonly string[] {
  const g = (i: number): number => groups[i] ?? 0;
  const dotted = (hi: number, lo: number): string => `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  const headZero = (upto: number): boolean => groups.slice(0, upto).every((x) => x === 0);
  const out: string[] = [];
  if (headZero(5) && g(5) === 0xffff) {out.push(dotted(g(6), g(7)));}          // ::ffff:x:x 映射
  else if (headZero(5) && g(5) === 0 && (g(6) !== 0 || g(7) !== 0)) {out.push(dotted(g(6), g(7)));} // ::x 兼容
  if (g(0) === 0x2002) {out.push(dotted(g(1), g(2)));}                         // 6to4
  if (g(0) === 0x2001 && g(1) === 0) {                                         // Teredo
    out.push(dotted(g(2), g(3)));                                              // 服务端
    out.push(dotted(~g(4) & 0xffff, ~g(5) & 0xffff));                          // 客户端（存反）
  }
  return out;
}

/** IPv6 自身的保留段：回环 ::1、未指定 ::、链路局部 fe80::/10、唯一本地 fc00::/7。 */
function isReservedV6(groups: readonly number[]): boolean {
  const first = groups[0];
  const last = groups[7];
  if (first === undefined || last === undefined) {return false;}
  const headZero = groups.slice(0, 7).every((g) => g === 0);
  if (headZero && (last === 0 || last === 1)) {return true;}
  return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? ''; // 去 IPv6 方括号与 zone 编号
  if (host.includes(':')) {
    const groups = v6Groups(host);
    if (groups === undefined) {return false;}
    const embedded = embeddedV4s(groups);
    return embedded.some(isReservedV4) || isReservedV6(groups);
  }
  return host === 'localhost' || host.endsWith('.localhost') || isReservedV4(host);
}

/**
 * 完整判定：先查字面量；不是 IP 形式才做域名解析，把每个解析结果再过一遍字面量判定。
 * 已是公网 IP 字面量的不再查 DNS——答案不可能比字面量更好。
 *
 * `viaProxy` 为真时跳过域名解析那一步，只按字面量判。理由：请求交给代理后，本机解析出的地址
 * 描述的是一条**不会走的路**（实际连接对象是代理），拿它当 SSRF 证据会误杀——被污染的 DNS 会把
 * 境外站点返到保留段地址，造成"配了代理仍被判定为内网"。不是放松：字面量一层照旧全量拦，
 * 模型直接写 http://127.0.0.1、http://169.254.169.254、http://[::ffff:127.0.0.1] 依旧被拒；
 * 真要让代理去访问内网，那是代理软件的策略，不在本层职责内。
 *
 * resolve 可注入（缺省用系统解析），以便测试把"域名解到内网"这一危险形状离线复现。
 */
export async function isPrivateTarget(
  hostname: string,
  options: { viaProxy?: boolean; resolve?: (host: string) => Promise<readonly string[]> } = {},
): Promise<boolean> {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateHost(bare)) {return true;}
  if (isIP(bare) !== 0) {return false;}
  if (options.viaProxy === true) {return false;}

  const resolve = options.resolve ?? defaultResolve;
  try {
    const addresses = await resolve(bare);
    return addresses.some(isPrivateHost);
  } catch {return false;}
}

async function defaultResolve(host: string): Promise<readonly string[]> {
  const entries = await lookup(host, { all: true });
  return entries.map((entry) => entry.address);
}

/**
 * 环境里是否已配代理（与 Node 取信的变量名同集）。用于装配层判定：用户只导环境变量
 * 而没写配置项时，实际出口同样是代理，SSRF 判定得跟着退化。
 */
export function proxyActiveFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['ALL_PROXY', 'all_proxy', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']
    .some((key) => (env[key] ?? '').trim() !== '');
}
