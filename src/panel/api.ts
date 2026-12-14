/**
 * api.ts —— 面板数据装配的出口（barrel）
 *
 * 原先这里是一千一百行的单体文件，装着会话、产物、缓存、运行、配置、仪表盘六件事。
 * 拆成领域文件后，本文件只做转发：路由层与视图层的 import 一字不改，"面板数据从 api.js 取"
 * 这个约定也不变。分文件的依据是**读者关心的边界**——改产物白名单的人不该被迫滚过配置回写。
 *
 * 纪律不变：这里只组合既有出口（trace reader/recorder、manifest、ResponseCache、path-safety、
 * governance、observability），绝不另立第二套数据语义；面板与 CLI 的每个操作仍落到同一批函数。
 * 规模取向也不变：本机自用、trace 数百个封顶，一切"每次全读"的实现都不设索引不缓存。
 */
export * from './context.js';
export * from './paging.js';
export * from './sessions.js';
export * from './files.js';
export * from './cache-view.js';
export * from './run.js';
export * from './settings.js';
export * from './dashboard.js';
