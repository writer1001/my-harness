# 图题走 image-view，工具白名单别漏了它
when: 要读图中数值/曲线/榜单，或模型说「本环境没有 image-view 工具」只能靠 OCR 时

图题（折线图读数、榜单截图、示意图数值）首选 file-download 存原图后用 image-view 看图逐点读，比 OCR 快且准。image-view 已在框架注册，但**工具按 profile 的工具白名单启用**：spider.json 等 profile 的 tools 数组若没列 image-view，本地测试的模型就看不到它，只能退化到 OCR。bench.json（真实跑分）本来就有 image-view。

结论：本地用 dsh 测图题前，确认该 profile 的 tools 数组含 image-view；否则现象是模型自称「没有 image-view」而去硬啃 OCR。曲线读数题即使有 image-view，也常需 ffmpeg 裁剪放大再逐点比对。
