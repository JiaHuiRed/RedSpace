# 局域网互联 v0.1

1. Windows RedSpace 打开要在手机继续的会话。进入「设置 → 局域网互联」，选择可信 Wi‑Fi/网卡的私人 IPv4，确认当前工作区和会话后开启。默认关闭；没有公网监听、自动防火墙更改或路由发现。
2. Android 用匹配版本的 RedSpace Mobile 扫设置中的二维码。无相机时可手动输入 HTTPS 地址、8 位码和完整 SHA‑256 证书指纹。一码一机、5 分钟有效。再加设备前刷新码，已配对设备不掉线。
3. 手机展示所选会话的文字历史和流式回复、发普通文本、中止当前任务。不会获得工作区内其他会话或桌面权限；手机输入轮禁用 CUA，审批和选择工具/模型留在电脑。点「撤销」断开单机，「停止」取消所有设备与监听。

## 实现与验收

- 复用原来的 TLS 网关、Android Native 配对/证书验证、令牌存储和 V2 SessionFeed。手机 Web 入口只打包这一页，Android WebView 从本地资源载入，不嵌桌面工作台。
- Android 原生 WindowInsets 取系统栏和挖孔、安全底部与 IME；网页用同一个灵动岛显示配对、连接或生成状态，断线可重连。Android 11+ 实际 inset 仍需在真机横屏、手势/三键导航、挖孔及中文键盘下确认。
- 本机测试使用固定证书 HTTPS 与模拟 Sidecar，覆盖扫码字段、授权范围、流式和中止、撤销。Chromium 390 CSS 像素窄屏、模拟状态栏和键盘压缩不代表真机 Wi‑Fi 或 Android WindowInsets 实测。
- Windows TLS 证书生成依赖原有 OpenSSL，可用 Git for Windows 附带的 OpenSSL；先确认同一可信局域网及本机系统防火墙允许现有应用的私人网络访问。
- Android 构建：进入 mobile/android，使用 Gradle Wrapper 和 Android SDK 36 / Build Tools 35.0.0，运行 testDebugUnitTest assembleDebug。应用使用现有网络访问权限、扫码时请求相机，不需要公网配置。
