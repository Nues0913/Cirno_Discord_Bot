# Cirno Discord Bot

Cirno 可以在 Discord 語音頻道播放本地音檔和遠端曲庫的歌曲。選用的網頁播放器可控制頻道的共用佇列，也能在瀏覽器獨立播放。Bot 另支援進場音效與複製文管理。

## 安裝與啟動

需要 Node.js 22.12.0 以上、npm、Discord Bot Token 與應用程式 ID。Bot 使用 Message Content Intent 處理文字指令，請在 Discord Developer Portal 啟用。語音播放需要查看頻道、連線和說話權限。

取得專案後，在根目錄執行以下指令。已有的設定檔會保留。

```bash
npm ci
npm run build
[ -f .env ] || cp .env.example .env
```

在根目錄的 `.env` 填入 `TOKEN` 和 `CLIENT_ID`。其餘設定可依使用方式選擇。

| 使用方式 | 需要的設定 |
| --- | --- |
| 本地播放 | 把音檔放在 [assets/songs/](assets/songs/README.md)，點歌時指定 `source:local` |
| 遠端播放、個人清單或網站 | 設定 `REMOTE_MUSIC_API_URL` 與 `REMOTE_MUSIC_API_TOKEN`，使用能傳送音檔的 `music_server` Nginx 入口 |
| 進場音效 | 設定 `VOICE_CHANNEL_IDS`，音檔目錄預設為 `assets/songs` |
| 指令重載 | 指定可執行 `!reload` 的 `TESTER_ID` |

### 只啟動 Bot

```bash
npm start
```

### 同時啟動 Bot 和網站

先完成根目錄建置，再安裝網站套件。合併入口會啟動 Bot，同一實例只需執行一個入口。

```bash
npm --prefix web ci
[ -f web/.env ] || cp web/.env.example web/.env
npm --prefix web run build
npm --prefix web start
```

本機預設入口為 [http://127.0.0.1:3100/web/](http://127.0.0.1:3100/web/)。對外部署請先設定 `web/.env` 的 `WEB_PUBLIC_URL`，並閱讀[網站安裝與帳號說明](web/README.md)。網站帳號依輸入的 Discord ID 建立，沒有驗證 Discord 本人身分。

## 串流與音量

- 預設使用 `REMOTE_MUSIC_MODE=stream`。Bot 先緩衝約 3 秒的音訊資料，再逐框調整音量和編碼。可用 `REMOTE_MUSIC_BUFFER_SECONDS` 調整為 0–10 秒。緩衝越長，開始播放前需讀取的資料越多。
- 遠端支援 HTTP Range 時，傳輸中斷可從缺少的位元組續傳。Bot 會檢查音檔長度與 SHA-256。部分 M4A 索引位於檔尾，仍需先完整接收並驗證才能播放。
- 網頁音量為 **0–500%**。拖曳時即時顯示百分比，Discord 語音在放開滑桿後套用，瀏覽器使用 Web Audio 即時調整。100% 以上可能失真。Discord 的 `/music volume` 指令維持 0–100%。
- 搬移曲庫時，先更新根目錄的 API 網址與金鑰，再檢查 `web/.env` 的曲庫覆寫值與上傳入口。既有收藏會比對曲庫網址，詳見[遠端曲庫設定](docs/bot-reference.md#遠端音樂曲庫)。

## 常用操作

先加入一般語音頻道，再使用下列指令。

| 指令 | 用途 |
| --- | --- |
| `/music play song:歌曲` | 播放遠端歌曲。本地歌曲加上 `source:local` |
| `/music library` | 搜尋及瀏覽曲庫 |
| `/music queue`、`/music panel` | 查看佇列與共用面板 |
| `/music pause`、`/music resume`、`/music skip`、`/music stop` | 暫停、繼續、跳曲及停止 |
| `/playlist create`、`/playlist list`、`/playlist play` | 管理個人清單，每人最多 20 份，每份最多 100 首 |
| `/copyessay`、`/copymanager` | 查詢與管理複製文 |

Cirno 不會在被提及時自動回覆。若另有聊天後端共用 Discord 應用程式，請依[共用部署說明](docs/bot-reference.md#共用-discord-應用程式部署)分配互動與指令註冊。

## 開發與驗證

開發可用 `npm run dev`。下列指令在根目錄執行，網站測試使用 Bot 的建置產物。

```bash
npm run typecheck
npm run check:architecture
npm test
npm --prefix web run typecheck
npm --prefix web run test:unit
```

跨服務測試另需建置 `music_server/api`，部分測試需要 Docker、Nginx 或 Chromium。參閱[測試說明](docs/testing.md)與[網站測試](web/README.md#測試)。

更新後依序重新建置 Bot 與網站，再重啟使用中的入口。重啟會結束目前語音與佇列。請保留本機 `.env`、`web/.env`、資料庫與音檔，提交前檢查 `git diff --cached`，避免帶入帳號資料、金鑰、日誌或內部網址。

- [完整指令與環境設定](docs/bot-reference.md)
- [模組架構](docs/architecture.md)
- [日誌分級與輸出](src/shared/logging/README.md)
- [網站備份、升級與還原](web/docs/reference.md#備份升級與還原)
