/**
 * registry.ts —— 工具「登记簿」
 *
 * 作用：提供「工具名 → 工具工厂函数」的映射，供 preset 解析时按名字取工具。
 *
 * 为什么需要它：preset 文件里只存工具「名字」（字符串），但运行时要的是
 * 「实例」。这个类就是"按名字换实例"的中间层。
 *
 * 核心原则「注册即副作用」：register 是唯一写入入口，且返回一个「注销函数」；
 * 调用注销函数即撤销本次注册。于是"挂上去"与"拆下来"永远成对。
 */
import type { Tool } from '../types/index.js';

/** 注销函数：调用一次，撤销一次注册。 */
export type Disposer = () => void;

/** 工具工厂函数：接收上下文，产出工具实例。 */
export type ToolFactory<TCtx> = (context: TCtx) => Tool;

/**
 * 泛型类：TCtx 是"构造工具所需的上下文类型"。
 * 注册表不指定上下文具体是什么，由实例化方指定（本项目是 ResolvedConfig）。
 * 泛型的意义：这套"登记/查找"逻辑对任意上下文通用，具体类型交给用的人。
 */
export class ToolRegistry<TCtx> {
  /** 名称 → 工厂 的内部映射；外界不可直接碰。 */
  private readonly factories = new Map<string, ToolFactory<TCtx>>();

  /**
   * 完成登记一个工具工厂函数的动作。
   * - 重名直接抛错：让配置的冲突在装配期暴露，而不是运行中途。
   * - 返回幂等注销器：调用仅删除该工厂，多次调用效果幂等。
   */
  register(name: string, factory: ToolFactory<TCtx>): Disposer {
    if (this.factories.has(name)) {
      throw new Error(`工具 "${name}" 已被注册，拒绝重复注册`);
    }
    this.factories.set(name, factory);

    let disposed = false; // 幂等开关：只删一次
    return () => {
      if (!disposed) {
        disposed = true;
        this.factories.delete(name);
      }
    };
  }

  /**
   * 按名字解析出工具实例。
   * - 未注册 → 抛「未知工具」并列出可用名单（fail-loud）。
   * - 已注册 → 用上下文调用工厂，产出实例。
   */
  resolve(name: string, context: TCtx): Tool {
    const factory = this.factories.get(name);
    if (factory === undefined) {
      const available = [...this.factories.keys()].join(', ') || '无';
      throw new Error(`未知工具 "${name}"。可用工具：${available}`);
    }
    return factory(context);
  }

  /** 当前已登记的名称快照。 */
  names(): readonly string[] {
    return [...this.factories.keys()];
  }

  /** 当前登记数量。 */
  get size(): number {
    return this.factories.size;
  }
}
