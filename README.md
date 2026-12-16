# MediaGrab

[English](README.md) | [简体中文](README.zh-CN.md)

A free Chrome extension that adds **⬇ Download** and **⬇ Image** buttons
next to videos and large images on the page. One click downloads the video
at the quality you pick, records a live stream, or saves images at original
size — singly, all images in a post, or all images on the page.

Split audio/video streams (HLS/DASH) are merged into a single mp4 right in
your browser. No server, no account, no tracking.

## Install

1. Download `mediagrab-v60.zip` from the
   [Releases](https://github.com/schienwang/MediaGrab/releases) page and unzip it.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder.
5. Refresh the page you want to download from.

To update: overwrite the folder with the new version, click the reload icon
on `chrome://extensions`, then refresh the page.

## How to use

- **Video**: a `⬇ Download` button sits at the top-left of each video.
  Click it and pick a quality. `🔊 Audio` means the file has sound;
  `🔇 Video only` means it does not.
- **Image**: hover a large image and click `⬇ Image` at its top-right.
  Download the original, all images in the post, or all images on the page.
- **Live**: on a live page, click `⬇ Download`, pick a quality, then record
  for 30 seconds, 1 minute or 3 minutes. The button shows progress;
  tap it twice to stop early. If the connection drops, recording reconnects
  automatically, and whatever was recorded is always saved.

Tip: if nothing is detected, play the video for a few seconds first, then
click.

## Supported sites

| Site | Video | Images | Live recording |
|---|---|---|---|
| X / Twitter | ✅ | ✅ original size | — |
| Instagram / Threads / Reels | ✅ | ✅ incl. carousels, bulk | — |
| TikTok | ✅ no-watermark first | ✅ covers & photo posts | ✅ |
| Douyin | ✅ no-watermark first | ✅ covers & photo posts | ✅ |
| Bilibili | ✅ | ✅ | ✅ |
| Kuaishou | ✅ | ✅ | ✅ |
| Xiaohongshu / Rednote | ✅ | ✅ | ✅ |
| Facebook | ✅ | ✅ | — |
| Reddit | ✅ | ✅ | — |
| Vimeo | ✅ | ✅ covers | — |
| Pinterest | ✅ | ✅ originals | — |
| Weibo | ✅ | ✅ | — |
| Bluesky, Twitch, Dailymotion, Streamable, Snapchat, Tumblr, Toutiao, SoundCloud | ✅ generic detection | ✅ | Twitch: save current clip |
| Any other site | ✅ mp4 / HLS / audio detection | ✅ | — |
| YouTube | ❌ signed split streams | — | — |
| DRM-protected streams (e.g. Netflix) | ❌ | — | — |

Notes:

- Instagram/Facebook top qualities are often VP9/AV1, which QuickTime
  cannot play (IINA/VLC can). The quality menu labels the codec and puts
  H.264 first.
- Live recordings save as `.mp4` where possible, otherwise `.flv`
  (plays in IINA/VLC).
- Sites redesign their pages from time to time; a site that stops working
  usually needs a small update.

## Bug reports

Found a bug, or a site that stopped working? Please report it on X:
[@schienwang](https://x.com/schienwang) — a screenshot and the page link
help a lot.

## Disclaimer

MediaGrab is for **personal use only**. Download only content you have the
right to save, and respect each site's terms of service and the rights of
content creators. The author is not responsible for misuse.

## License

MIT. Bundles [mp4box.js](https://github.com/gpac/mp4box.js) (BSD-3-Clause)
for in-browser mp4 merging; see `THIRD_PARTY_LICENSES.md`.

Made with Muse.
