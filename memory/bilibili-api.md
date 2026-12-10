# B站接口：视频详情稳定可用，投稿列表限流极严
when: 要读 B 站 UP 主投稿或连续调接口前

web-interface/view 匿名反复调用均 code=0；space/arc/search 同一 IP 首发成功后紧接着就返 -799（频繁），部分 UID 直接 412；space/wbi/acc/info 需 wbi 签名（-352，不做协议）。结论：一次任务里投稿列表只调一次，UP 主昵称改从视频详情里取。
