/**
 * bench-attachments.test.ts —— 附件链接遮蔽（平台文档的硬要求）
 *
 * 文档原文："轨迹中只保留附件编号，省略带签名的链接。"上一轮交上去的真实轨迹里，
 * user 行原样带着 `![附件 1](https://…aliyuncs.com/…?Expires=…&Signature=…)`——
 * 一条仍然有效的签名链接被交进了上传通道。这里钉两件事：该遮的遮掉，不该遮的别碰。
 */
import { describe, expect, it } from 'vitest';
import { attachmentMask } from '../../src/bench/attachments.js';

const SIGNED = 'https://aidata-lm.oss-cn-heyuan.aliyuncs.com/coze/harness-bench/run-9/inv_001.png?Expires=1797230000&OSSAccessKeyId=TMP.3KnB&Signature=aB3%2Fcd%3D';
const SIGNED_CSV = 'https://aidata-lm.oss-cn-heyuan.aliyuncs.com/coze/harness-bench/run-9/items.csv?Expires=1797230000&Signature=eF5%2Fgh%3D';

describe('attachmentMask', () => {
  it('图片 markdown 整体塌缩成题面写的编号', () => {
    const prompt = `核对发票金额。\n![附件 1](${SIGNED})`;
    const mask = attachmentMask(prompt);
    expect(mask.count).toBe(1);
    expect(mask.apply(prompt)).toBe('核对发票金额。\n附件 1');
  });

  it('普通文件链接同样处理，并按出现顺序编号（题面没写名字时）', () => {
    const prompt = `看图 ![](${SIGNED}) 与表 [](${SIGNED_CSV})`;
    const mask = attachmentMask(prompt);
    const out = mask.apply(prompt);
    expect(out).toContain('附件 1');
    expect(out).toContain('附件 2');
    expect(out).not.toContain('aliyuncs');
    expect(out).not.toContain('Signature');
  });

  it('题面写了名字就用题面的名字（附件编号不是这里造的）', () => {
    const mask = attachmentMask(`![发票图](${SIGNED})`);
    expect(mask.apply(`![发票图](${SIGNED})`)).toBe('发票图');
  });

  it('模型把签名链接抄进正文或工具参数里也遮掉（裸出现的 URL）', () => {
    const mask = attachmentMask(`![附件 1](${SIGNED})`);
    expect(mask.apply(`我抓了 ${SIGNED} 得到结果`)).toBe('我抓了 附件 1 得到结果');
    expect(mask.apply(SIGNED)).toBe('附件 1');
  });

  it('题面没给附件时是恒等变换，且不算正则（每题都跑，别白烧 CPU）', () => {
    const mask = attachmentMask('只有一句话，没有链接');
    expect(mask.count).toBe(0);
    expect(mask.apply('任意文本')).toBe('任意文本');
  });

  it('模型自己搜来的来源链接**不受影响**——那是答案的证据，遮了就无从核对', () => {
    const source = 'https://www.rfc-editor.org/info/rfc42';
    const mask = attachmentMask(`![附件 1](${SIGNED})`);
    expect(mask.apply(`依据 ${source} 与 ![别的](${source})`)).toContain(source);
  });

  it('同一 URL 重复出现只占一个编号；互为前缀的两条不会互相切碎', () => {
    const short = 'https://x.test/a?sig=1';
    const long = 'https://x.test/a?sig=1&extra=2';
    const mask = attachmentMask(`![](${short}) ![](${long})`);
    const out = mask.apply(`先 ${long} 后 ${short}`);
    expect(out).not.toContain('sig=1');
    expect(out).toBe('先 附件 2 后 附件 1');
  });

  it('尖括号包裹的链接形式也认（CommonMark 允许 <url>）', () => {
    const mask = attachmentMask(`![附件 1](<${SIGNED}>)`);
    expect(mask.apply(`![附件 1](<${SIGNED}>)`)).toBe('附件 1');
  });
});
