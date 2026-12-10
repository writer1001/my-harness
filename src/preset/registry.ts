/**
 * registry.ts —— 工具登记簿
 *
 * 角色文件里存的是工具名字，运行时要的是实例，这个类就是按名字换实例的中间层。
 * 注册是唯一的写入口，且每次返回一个注销函数：挂与拆成对出现，切换角色不会让上一
 * 个角色的工具残留。
 *
 * 解析到未注册的名字时抛错并列出当前可用名单。宁可当场失败也不返回 undefined，
 * 把错误推到离根因很远的执行处；配置写错的名字应该在装载点就被抓住。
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
   * 按名字解析出实例：先查登记，查无此人则抛错并附可用名单；
   * 查到则用上下文调工厂产出实例。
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

  /**
   * 当前登记的浅快照，配 {@link restoreSnapshot} 使用。
   *
   * 存在的理由只有一条：批量装载外部插件时，中途失败必须能**整体退回装载前**，而不是
   * 留下一个"配置里并未启用、却能被调用"的残余工具。倒序调 disposer 做不到这件事
   * （其中某一个抛错就中断了），快照可以。
   */
  snapshot(): RegistrySnapshot {
    return [...this.factories];
  }

  /** 恢复到快照：抹掉快照之后的新增，并原样还原快照里的条目（工厂引用不重建）。 */
  restoreSnapshot(snapshot: RegistrySnapshot): void {
    this.factories.clear();
    for (const [name, factory] of snapshot) {this.factories.set(name, factory as ToolFactory<TCtx>);}
  }

  /** 当前登记数量。 */
  get size(): number {
    return this.factories.size;
  }
}

/** 登记簿的内部状态快照：名称与工厂引用的成对集合（不依赖上下文类型）。 */
export type RegistrySnapshot = readonly (readonly [string, ToolFactory<never>])[];
