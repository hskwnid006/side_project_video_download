# 影片下載

貼上 X（推特）或 Instagram 貼文的網址，下載裡面的影片。

- 手機（iPhone）：用 Safari 打開，「分享 → 加入主畫面」。下載完按「存到相簿」，再選「儲存影片」。
- 電腦：下載完直接存到「下載」資料夾。

網頁本身是純靜態、沒有追蹤。X 的貼文資料由 [FxTwitter](https://github.com/FixTweet/FxTwitter) 提供；Instagram 由自己的 Cloudflare Worker（`worker/ig-worker.js`）找出影片網址。影片都直接從 X／IG 下載。
請只下載自己有權保存的影片，個人使用。
