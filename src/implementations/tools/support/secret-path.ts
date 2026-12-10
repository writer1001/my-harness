/**
 * secret-path.ts —— 凭据文件名单与两侧（读/写）拒办文案
 *
 * 为什么这些文件要特殊对待：一旦内容进了模型窗口，密钥明文就会随请求发给服务商、并永久写进
 * 会话记录。工具白名单挡不住模型从正当工具里读它们，只能在文件入口按名字拦。
 *
 * 名单必须同时管读与写：只拦读等于留了个反向口子——能写就能覆盖凭据文件本身。同理它也是
 * 内容搜索的排除条件：搜一句 "apiKey" 就能把所有密钥连行号一起带进窗口。
 *
 * 定位要说清：这是**限速带，不是墙**。shell 工具 `cat config.json` 完全畅通，改名复制也拦不住。
 * 拦住得从角色里摘掉 shell，那是能力裁剪而不是名单能解的题。自用场景防的是误操作，不是对抗。
 */

/** 归一化后的相对路径形态：config.json、.env 家族、cookies 类登录态。 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /^config\.json$/i,
  /(^|\/)\.env([./]|$)/i,
  /(^|\/)cookies[^/]*\.txt$/i,
];

/** 路径是否命中凭据名单。入参是相对项目根的路径（分隔符与开头 "./" 都先归一）。 */
export function isSecretPath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  return SECRET_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** 拒读文案（同一路径反复问也不松口）；不命中返回 undefined。 */
export function secretReadNote(relPath: string): string | undefined {
  if (!isSecretPath(relPath)) {return undefined;}
  return `File Error: "${relPath}" 含凭据，框架不读——读入窗口会把密钥明文发给服务商并永久落 trace；需要时请用户自行查看`;
}

/** 拒写文案：写侧同守，否则"不许读"能被"直接覆盖"绕过。 */
export function secretWriteNote(relPath: string): string | undefined {
  if (!isSecretPath(relPath)) {return undefined;}
  return `File Error: "${relPath}" 含凭据，框架不改写——配置与密钥由用户自己维护，模型写入会连带影响后续所有会话`;
}
