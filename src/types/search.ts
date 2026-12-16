/**
 * 检索后端的身份词汇。
 *
 * 放在契约层而不是配置层或工具层，是因为两边都要用它而 `config/` 与 `implementations/`
 * 互不引用（依赖方向由 test/architecture.test.ts 执法）：配置校验取值范围、装配决定顺序，
 * 名字必须是同一个来源，否则两处枚举各自漂移，配置写了 "serper" 而装配只认 "serp"。
 *
 * 这里是纯类型；具体后端实例与缺省顺序住在 `implementations/tools/web/search/`。
 */
export type SearchBackendName = 'serper' | 'tavily' | 'duckduckgo';
