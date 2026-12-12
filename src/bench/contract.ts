/**
 * contract.ts —— 平台契约里的常量（测试与实现共用一处，避免各写各的字面量）
 *
 * 存在理由：这些数字是"平台怎么校验、上传窗口有多大"的直接投影，改动等于改契约。
 * 放进实现文件里会让测试只能硬编码同一串数字（上一版的标记长度就是这么写死的）。
 */

/** 结果标记——Runner 按这对标记取 JSON，标记外内容一律忽略。 */
export const RESULT_OPEN = '<hb_result>';
export const RESULT_CLOSE = '</hb_result>';
/** 平台轨迹文件名（落在工作目录；outputs 盘点时排除自身）。 */
export const TRACE_FILE_NAME = 'hb-trace.jsonl';

/**
 * 交卷轨迹的体积预算（UTF-8 字节）。判据来自平台侧的上传窗口：单题上传最多 300 秒、故障重试
 * 三次；一次站点爬取的原文动辄几 MB，照抄进轨迹会把"答得完整"变成"交不上去"。
 * 取 512 KB 是量级判断而非精确阈值——它足够容纳几十轮的过程摘要，又远小于任何合理网速下的
 * 300 秒窗口。超预算时按 CAP_LEVELS 逐级收缩字段长度，而不是丢弃整行（行序与 seq 必须连续）。
 */
export const MAX_TRACE_BYTES = 512 * 1024;

/** 字段上限的两档用途：交卷走收缩档，本地镜像走宽松档（复盘要看全文）。 */
export interface TraceCaps {
  readonly resultChars: number;   // 单条工具结果
  readonly argChars: number;      // 工具参数里的单个字符串
}

/** 交卷轨迹的首档：单条结果 4000 字符、单个参数串 2000 字符。 */
export const SUBMIT_CAPS: TraceCaps = { resultChars: 4_000, argChars: 2_000 };
/** 收缩阶梯：越靠后越小，最后一档几乎只留结构。 */
export const CAP_LEVELS: readonly TraceCaps[] = [
  SUBMIT_CAPS,
  { resultChars: 1_200, argChars: 400 },
  { resultChars: 400, argChars: 120 },
  { resultChars: 120, argChars: 0 },
];
/** 本地镜像的宽松档：复盘要看清过程，体积由磁盘而不是上传窗口约束。 */
export const MIRROR_CAPS: TraceCaps = { resultChars: 20_000, argChars: 6_000 };

/**
 * 提交产物条数上限：Runner 会逐个读取这些文件，条数直接压在上传窗口上。
 * 取舍顺序由 outputs.ts 决定——题目点名的文件优先，不是一律取最新。
 */
export const MAX_OUTPUT_FILES = 30;
