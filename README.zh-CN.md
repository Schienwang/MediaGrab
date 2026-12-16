# MediaGrab

[English](README.md) | [简体中文](README.zh-CN.md)

免费 Chrome 插件，在视频和大图旁边加 **⬇ Download** 和 **⬇ Image** 按钮。
一键按你选的清晰度下载视频、录制直播，或保存原图——单张、整帖全部图片、
整页全部图片都可以。

音视频分离的流（HLS/DASH）直接在浏览器里合并成一个 mp4。无服务器、
无账号、无追踪。

## 安装

1. 从 [Releases](https://github.com/schienwang/MediaGrab/releases) 页面下载
   `mediagrab-v60.zip` 并解压。
2. 在 Chrome 打开 `chrome://extensions`。
3. 打开右上角的**开发者模式**。
4. 点**加载已解压的扩展程序**，选择解压后的文件夹。
5. 刷新你要下载的页面。

更新：用新版本覆盖文件夹，在 `chrome://extensions` 点刷新图标，再刷新页面。

## 使用方法

- **视频**：每个视频左上角有 `⬇ Download` 按钮，点它选清晰度。
  `🔊 Audio` 表示有声音，`🔇 Video only` 表示没声音。
- **图片**：鼠标移到大图上，点右上角的 `⬇ Image`。可下载原图、
  整帖全部图片或整页全部图片。
- **直播**：在直播页点 `⬇ Download`，选清晰度，再选录制 30 秒、
  1 分钟或 3 分钟。按钮会显示进度；连点两次提前停止。断线会自动重连，
  已录到的内容一定会保存。

小提示：如果没侦测到，先播放几秒再点。

## 支持的网站

| 网站 | 视频 | 图片 | 直播录制 |
|---|---|---|---|
| X / Twitter | ✅ | ✅ 原图 | — |
| Instagram / Threads / Reels | ✅ | ✅ 含轮播、批量 | — |
| TikTok | ✅ 无水印优先 | ✅ 封面和图文帖 | ✅ |
| 抖音 | ✅ 无水印优先 | ✅ 封面和图文帖 | ✅ |
| 哔哩哔哩 | ✅ | ✅ | ✅ |
| 快手 | ✅ | ✅ | ✅ |
| 小红书 / Rednote | ✅ | ✅ | ✅ |
| Facebook | ✅ | ✅ | — |
| Reddit | ✅ | ✅ | — |
| Vimeo | ✅ | ✅ 封面 | — |
| Pinterest | ✅ | ✅ 原图 | — |
| 微博 | ✅ | ✅ | — |
| Bluesky、Twitch、Dailymotion、Streamable、Snapchat、Tumblr、今日头条、SoundCloud | ✅ 通用侦测 | ✅ | Twitch：保存当前片段 |
| 其他网站 | ✅ mp4 / HLS / 音频侦测 | ✅ | — |
| YouTube | ❌ 签名分离流 | — | — |
| DRM 保护的流（如 Netflix） | ❌ | — | — |

说明：

- Instagram/Facebook 最高清晰度常是 VP9/AV1，QuickTime 播不了
  （IINA/VLC 可以）。清晰度菜单会标注编码，H.264 排前面。
- 直播录制尽量存 `.mp4`，不行存 `.flv`（IINA/VLC 可播）。
- 网站不定期改版，某个站突然不能用通常需要小更新。

## Bug 反馈

发现 bug，或某个站不能用了？请到 X 上留言：
[@schienwang](https://x.com/schienwang)——附截图和页面链接最有帮助。

## 免责声明

MediaGrab **仅供个人使用**。只下载你有权保存的内容，遵守各网站服务条款
和创作者的权利。作者不对滥用负责。

## 许可证

MIT。内置 [mp4box.js](https://github.com/gpac/mp4box.js)（BSD-3-Clause）
用于浏览器内 mp4 合并；见 `THIRD_PARTY_LICENSES.md`。

Made with Muse.
