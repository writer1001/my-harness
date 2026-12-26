# llm/ —— 模型后端（领域类型 ↔ wire 的双向翻译）

整个项目里唯一允许知道 HTTP、鉴权与厂商报文长相的地方。往上交出去的都是领域类型，往下发出去
的才是厂商格式，转换只在这一层。组织单位是**接口方言**而不是厂商：市场上主流后端收敛在三种
报文家族里，厂商只是地址与模型名的事，不配拥有代码分支。

| 文件 | 职责 |
|---|---|
| `openai-compatible.ts` | OpenAI chat-completions 方言（也是兼容面最广的一家）：报文翻译、SSE 解析、阻塞与流式收发 |
| `retry.ts` | 模型请求的可重试判定、指数退避 + 抖动、尊重 `Retry-After`；三家方言共用的 `fetchWithRetry` |
| `anthropic-provider.ts` | Claude Messages 方言：system 顶层化、tool_use/tool_result 块、双行 SSE |
| `gemini-provider.ts` | Google generateContent 方言：模型名进路径、model 角色、functionCall/functionResponse |
| `tool-text-protocol.ts` | 文本工具协议装饰器：给不支持原生调用的端点补上工具能力 |
| `factory.ts` | 按配置 type 选方言、按需套装饰器；方言清单的唯一维护处 |
| `models.ts` | `probeModels` 探测模型清单，可被调用方的运行信号取消 |
| `proxy-fetch.ts` | 把模型请求绑定到指定代理的 fetch（显式 dispatcher、代理认证与临时 CA）；评测里模型专用出口，不牵动工具的全局出口 |
| `router.ts` | 多后端故障转移 |
| `scripted-provider.ts` | 不联网的假后端，供离线测试 |
| `index.ts` | 出口 |

要点：

- 三个正交的兼容维度。**协议**靠方言实现，新增家族是加文件；**工具能力**靠
  `supportsTools` 声明，false 时工厂自动套文本协议——声明与兜底都发生在装配处，
  循环与路由器不感知；**用途**靠配置的 routing 分流，主对话、命名、压缩各用各的
  后端序列（见 app 模块）。
- wire 边界：领域驼峰、厂商蛇形，翻译只在各方言文件内。system 的安放位（消息里、
  顶层参数、独立字段）与结束原因的词表都属方言差异，出这一层就统一成领域语义。
  anthropic 与 gemini 自行拼接版本段，因此 `baseUrl` 只接受站点根，带 `/v1` 或 `/v1beta` 响亮拒绝；
  openai-chat 不拼版本段，地址形态由配置自定。
- 视觉输入的方言差异：题面远程图链走 `image_url`（Gemini 方言不收，退为文字占位）；
  工具产出的内联图片走 `image_data`，分别映射成 OpenAI 的 `data:` URL、Anthropic 的 base64
  `source`、Gemini 的 `inlineData`。`supportsVision=false` 时一律退为文字占位，不静默丢图。
- 多模态门控：`supportsVision` 由配置声明，缺省 false。支持时图片按各家形态发出，
  不支持时降级成文字占位——文本模型收到图片数组会直接报错，而静默丢图更危险，模型
  会以为自己看过。Gemini 方言只收内联字节不收 URL，代为抓取会引入框架管不到的出网点，
  因此 URL 型图片恒为占位；工具产出的内联图片（image_data）则走其原生 inlineData。
- Router：当前后端失败（网络/非 2xx/缺凭据）切下一个，全失败抛最后一个错误。**取消不算
  后端故障**：signal 已起效或调用中收到中止，立即上抛而不轮换——对所有后端换着试一遍
  只会产生多余的日志与调用，把"调用方取消"误报为"各后端故障"。流式模式一旦已吐出增量就不再切换，避免重复输出；
  实例跨用途共用，分流只是路由器换子序列。
- **单请求重试**：三家方言统一走 `retry.ts` 的 `fetchWithRetry`——网络故障与 408/429/5xx 重试（缺省额外 2 次，指数退避 +
  抖动，尊重 `Retry-After` 但单次等待封顶 8 秒）。4xx（除 408/429）不重试，取消不重试；
  流式只在拿到响应体之前重试，已开始吐增量就如实上抛，避免消费方看到重复文本。
  重试只发生在一个 provider 内部，Router 的后端轮换仍只处理"这一家彻底不可用"。
- **失败冷却**：某后端失败后记一个短窗口（缺省 30 秒，`LLMProviderRouterOptions.cooldownMs=0` 关闭），
  窗口内后续调用把仍在冷却的后端排到末尾——否则首选后端持续故障时每轮都会先发起一次注定失败的
  请求。冷却中的后端并未出局，仍参与本轮兜底，所以"全失败抛最后一个错误"不变；窗口过期自然回原位，
  另一个后端成功也不替它清冷却（没被证明恢复）。这是纯内部调度状态，不触碰发给模型的任何内容，
  也不击穿前缀缓存；全部后端都在冷却时退回原序，保持顺序确定。
- 流式解析各家分帧不同（单行 data、双行 event+data、整对象增量），都归一成同一族
  chunk（文本增量/调用增量/用量/收尾），循环只消费这一族。
- **用量与缓存遥测**：`TokenUsage.cachedTokens` 是命中提示缓存的输入 token 数（promptTokens
  的子集），三家方言各自解析厂商字段——OpenAI/DeepSeek `prompt_tokens_details.cached_tokens`
  或 `prompt_cache_hit_tokens`、Anthropic `cache_read_input_tokens`、Gemini
  `cachedContentTokenCount`。厂商不报就缺席，不伪造 0；"缺席"和"0% 命中"是两种诊断信号。
  `utils/format` 的 `cacheHitText` 是三个呈现面共用的口径。另有 `cacheCreationTokens`（仅显式断点
  方言上报）与 `cacheWriteText`：写入缓存要付溢价，只有把命中量与写入量并列看，才能判断 D2 的
  断点是否值得开启——命中率长期偏低时写入的开销超过收益。两者都遵守"厂商不报就缺席"。
- **显式缓存断点**：OpenAI/DeepSeek/Gemini 自动缓存，Anthropic 必须显式打 `cache_control`。
  配置的 `llmProviders[].cacheControl` 仅对 anthropic 方言生效：在 system（角色提示）与最后一个
  工具定义上打 ephemeral 断点，这段前缀会话内字节不变、跨轮命中。缺省关闭，收益以 cachedTokens
  遥测验证——断点位置变动会击穿缓存，别在运行时改。

易错点：在这一层之外翻译报文；把厂商名当 type 新增（type 是方言）；给不支持视觉的
模型发图片数组；把条件请求式的"这行解析不了"当错误抛出（流式坏行跳过是宽容策略，
最终一致靠响应校验兜底）。
