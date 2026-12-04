/**
 * mammoth 类型垫片：上游包不带 TS 声明（DefinitelyTyped 也无），只声明本项目用到的面。
 * 运行时为 CJS，Node 的具名导出探测支持 `import { extractRawText }`。
 */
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
