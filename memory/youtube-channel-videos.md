# YouTube 频道视频列表：yt-dlp flat-playlist 取播放量排序
when: 要找出某 YouTube 频道播放量最高/最多的视频，web-render 渲染频道页拿不到视频标题时

频道「视频」页是重度 JS 渲染，web-render 的 mode=text 常把视频标题洗掉。改用 yt-dlp 抓列表最稳：

`yt-dlp --flat-playlist --print '%(view_count)s\t%(title)s' 'https://www.youtube.com/@<频道>/videos'`

一行一条「播放量+标题」，按第一列排序即得播放量最高的视频，再据标题判断领域。命令可能超过 shell 单次时限（慢频道 60–100 秒），用 timeout 包一层并给足预算；有的频道特别慢会反复超时，那属于该频道自身问题，换频道能过不代表它也能过。

已过验证案例：@NGCTaiwan 播放最高《台灣菁英戰士:陸戰蛙人》第五集约 980 万播放（军事纪录片）；@ourislandTAIWAN 反复超时未出结果。
