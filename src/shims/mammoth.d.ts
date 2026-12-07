/**
 * mammoth 类型垫片：上游包不带 TS 声明（DefinitelyTyped 也无），手写最小声明，
 * 只声明本项目用到的面。运行时为 CJS，Node 的具名导出探测支持 `import { extractRawText }`。
 */
// 环境声明，全局生效，任何文件 import 它都拿到类型。 .d.ts 不产出 dist，无副作用
declare module 'mammoth' {
  export interface MammothInput {
    readonly buffer: Buffer;
  }
  export interface RawTextResult {
    readonly value: string;
    readonly messages: readonly unknown[];
  }
  export function extractRawText(input: MammothInput): Promise<RawTextResult>;
}
