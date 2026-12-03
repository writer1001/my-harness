# llm/ —— 模型 Provider（领域类型 ↔ wire 的双向翻译）

唯一知道 HTTP、鉴权、厂商 payload 的地方。多后端：工厂选型 + 路由器故障转移。

| 文件 | 职责 |
|---|---|
| `openai-compatible.ts` | 公共基类：wire 翻译、chat/chatStream/post、SSE 解析、fetchImpl 注入 |
| `deepseek-provider.ts` | DeepSeek 后端（baseUrl/model 由 config 传入，无默认） |
| `modelscope-provider.ts` | ModelScope 后端（同上） |
| `factory.ts` | createLLMProvider：type → 实例 |
| `router.ts` | LLMProviderRouter：多后端按序尝试 |
| `scripted-provider.ts` | ScriptedLLMProvider + buildAssistantMessage/buildToolCall（mock/replay） |
| `index.ts` | 对外出口 |

要点：
- wire 边界：领域驼峰（topP/toolCalls）、厂商蛇形（top_p/tool_calls）；翻译只在基类。
- 多模态门控：`supportsVision`（由 config 声明，缺省 false）决定 image_url 片段发成多模态
  数组还是降级为 `[图片: url]` 文字占位——文本模型收到数组会直接 400，而静默丢图更危险
  （模型会以为自己看过）。
- `LLMProviderRouter`：当前后端失败（网络/非 2xx/缺 Key）切下一个，全失败抛最后一个错；
  流式「已产出增量即不切换」防重复输出。
- mock/replay：`ScriptedLLMProvider` 按脚本数组逐次返回；脚本耗尽重复最后一条。

易错点：在 llm 之外翻译 wire；新后端复制三百行（应继承基类）；给不支持视觉的模型发数组。
