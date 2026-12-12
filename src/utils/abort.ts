/**
 * abort.ts —— 取消判定的唯一写法
 *
 * 为什么必须写成函数而不能就地读属性：形如 `if (signal?.aborted === true) return` 的判定会让
 * 类型检查把后续读点收窄成恒 false，而 aborted 恰恰会在 await 之后改变——取消的生命力就在跨越
 * await 上。三处踩过同一坑（编排循环、后端路由、目录遍历），所以判定只留这一个出处。
 *
 * 住在 utils 而不是 core：编排层、模型层与工具层都要用它，而它们之间不许互相引用。
 */

/** 该停手了吗：signal 缺席算没取消。 */
export function aborted(signal?: AbortSignal): boolean {return signal?.aborted === true;}
