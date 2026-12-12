# Cirno 音樂網站

Cirno Discord Bot 的網頁播放器，提供曲庫搜尋、個人播放清單，以及瀏覽器與 Discord 語音播放。

歌曲與個人清單由 `music_server` 保存。網站帳號與登入資料使用獨立的 SQLite 資料庫。

## 功能

- 搜尋、排序及分頁瀏覽曲庫，支援多選歌曲和批次加入佇列。
- 建立、編輯及播放個人清單。
- 讓 Bot 加入使用者所在的語音頻道，從網站控制播放與佇列。
- 切換至瀏覽器播放，支援進度、循環與隨機播放。
- 桌機與手機都能調整 0–500% 音量。拖曳時會顯示百分比，Discord 在放開時送出一次指令，瀏覽器即時套用。
- Discord ID 註冊與登入、帳號設定及密碼修改。

歌曲僅供讀取。上傳入口導向 `music_server` 既有頁面。

## 環境需求

- Node.js **22.12.0 以上**與 npm。
- 已設定的 Discord Bot，以及可用的 `music_server` API 與音檔服務。

## 快速開始

### 1. 建置 Bot 與網站

取得專案後，在 Bot 專案根目錄依序建置。網站會引用 Bot 建置產物中的播放器介面。

```bash
npm ci
npm run build
npm --prefix web ci
npm --prefix web run build
```

### 2. 設定環境變數

依[Bot 安裝說明](../README.md#安裝與啟動)設定根目錄 `.env`，包含 `TOKEN`、`CLIENT_ID` 及遠端曲庫連線。網站設定放在 `web/.env`，首次安裝可以複製範例。

```bash
[ -f web/.env ] || cp web/.env.example web/.env
```

在本機使用時可保留以下設定。

```dotenv
WEB_ENABLED=true
WEB_HOST=127.0.0.1
WEB_PORT=3100
WEB_PUBLIC_URL=http://127.0.0.1:3100
```

`WEB_PUBLIC_URL` 必須與瀏覽器實際使用的網址一致。正式環境使用 HTTPS。其他設定可保留預設值。

### 3. 啟動

```bash
npm --prefix web start
```

啟動後可開啟[本機音樂室](http://127.0.0.1:3100/web/)。

此入口會一起啟動 Cirno 與網站。只需 Cirno 時使用根目錄的 `npm start`，兩個入口擇一執行。另一個 LLM 後端依共用應用程式指南部署。見[共用應用程式部署](../docs/bot-reference.md#共用-discord-應用程式部署)。

## 必要設定

| 變數 | 用途 |
| --- | --- |
| `WEB_ENABLED` | 啟用或停用網站 |
| `WEB_HOST`／`WEB_PORT` | 監聽位址與埠 |
| `WEB_PUBLIC_URL` | 瀏覽器使用的網站網址 |
| `WEB_AUTH_DB_PATH` | 認證資料庫，預設 `./data/auth.sqlite`，相對於 `web/` |
| `WEB_MUSIC_API_URL`／`WEB_MUSIC_API_TOKEN` | 留空沿用 Bot 的遠端曲庫設定 |
| `WEB_UPLOAD_URL` | 右上角「上傳歌曲」的目的地。請設為 music_server 對外上傳入口（Cloudflare Tunnel 的 `UPLOAD_PORT`）的 `/admin`；留空會導向 Bot 使用的內部曲庫網址，外部連線無法開啟 |

完整設定見 [`.env.example`](.env.example)。更新時保留根目錄 `.env`、`web/.env` 與認證資料庫。

## 帳號與播放

- 在登入頁選「建立帳號」，只填 Discord ID。註冊後請登入，建議使用者在設定頁修改初始密碼。
- 可在設定頁修改密碼，新密碼僅限英文或數字，至少 4 位；修改後需重新登入。
- Discord 播放前先加入一般語音頻道，Bot 需有查看頻道、連線與說話權限。
- 網站不驗證 Discord 本人身分。請將網站存取範圍限制在信任的使用者，並參閱[帳號維護說明](docs/reference.md)。
- 遠端連線中斷時，網站會在音檔提供明確範圍與強 ETag 的情況下嘗試續傳。瀏覽器可播放的格式依裝置而異。

## 測試

完成兩端建置後，在專案根目錄執行型別與單元測試。

```bash
npm --prefix web run typecheck
npm --prefix web run test:unit
```

若本機有 Chromium，可單獨測試登入、播放、斷線續傳、音量與行動版排版。這個測試使用暫存 SQLite、模擬的 Discord 播放器與合成音檔。Chromium 路徑預設為 `/usr/bin/chromium`，也可以設定 `BROWSER_PATH`。

```bash
(cd web && node --import tsx --test tests/browser/player-controls.test.mjs)
```

完整的 `npm --prefix web run test:integration` 和 `npm --prefix web run test:browser` 還需要已建置的 `music_server/api` 與 Docker。相關環境設定見[測試說明](../docs/testing.md)。

## 文件

- [帳號維護、備份與開發](docs/reference.md)
- [部署範例](deploy/README.md)
- [測試方式與驗證紀錄](../docs/testing.md)
- [Bot 架構](../docs/architecture.md)
