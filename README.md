# DOM Transfer

Brave で取得したページのビューポートを rrweb のスナップショットとして転送し、手元のブラウザで再構築する研究用プロトタイプです。初回アクセスでページごとの LCP と画像ごとの WebP 品質を計測し、再訪時に利用します。

## 起動

Node.js 22 以上と npm を用意します。既定の Brave は参照先の `../../SKP/skp-virtual-browser/output/brave-comparison/src/out/SkpRelease/brave` です。別の実行ファイルを使う場合は `BRAVE_PATH` または `BRAVE_EXECUTABLE_PATH` に指定します。

```sh
npm install
npm start
```

サーバ起動時に Brave をヘッドレスで起動し、`--enable-gpu-benchmarking` と `--no-sandbox` を指定します。Brave Shields の Aggressive 設定を確認した後、閲覧要求ごとに新しいブラウザコンテキストを作り、Puppeteer の Pixel 5 をエミュレートします。端末の設定は 393 × 851 CSS ピクセル、DPR 3、モバイル UA、タッチ有効です。外部接続には公開 IP を検証する代理サーバを使います。

## 使い方

1. `http://127.0.0.1:3000/` を開きます。ポートは `PORT` で変更できます。
2. 公開 HTTP(S) URL を入力して「表示」を押します。
3. 同じ URL を再度開くと、保存済みの LCP と画像品質を使います。画面の計測ログとサーバの標準出力で結果を確認できます。
4. Ctrl+C でサーバを終了します。

## 取得と転送

- 初回はナビゲーション前から Largest Contentful Paint を監視し、`networkidle2` までに観測した最大面積の候補を選びます。同面積の場合は後の候補を採用します。
- 再訪時は保存した XPath に一致する LCP 候補が現れた時点で取得を始めます。候補が一致しない場合や XPath がない場合は `networkidle2` で取得します。
- rrweb の Meta と Full Snapshot を 1 組送信します。Brave 内で表示領域と交差する要素やテキスト、レイアウトに必要な祖先、スタイルを残します。画像は `currentSrc` で選ばれた画像、CSS 背景、疑似要素、動画のポスターなどを対象にします。自動スクロールと後続の差分配信は停止しています。

### 画像の切り出しと品質評価

- Brave は rrweb のノード ID、XPath、画像 URL、表示範囲と CSS の描画設定を収集します。サーバは元画像を URL ごとに一度取得し、画像の描画範囲とビューポート・親要素の表示範囲との交差部分を求めます。
- `img` と単一の繰り返しなし背景画像を対象に、縮小表示なら描画先のピクセル数に縮小してから切り出します。切り出し境界には補間用に 1 ピクセルの余白を設けます。同じ URL でも範囲が異なれば別の画像を転送し、同じ範囲は共有します。再構築時はノード ID を使って元の位置と倍率で表示します。
- 拡大表示、回転などの変形、端数のある縮小、複雑な背景、アニメーションなどは画像全体を使います。
- 初回は切り出し後の画像と復号した WebP を同じ寸法の sRGB で比較します。品質 10〜100 を 10 刻みで試し、同じ XPath の全画像で SSIMULACRA 2 が 70 以上になる最初の品質を使います。透過画像は白と黒の背景で測定し、低い方のスコアで判定します。
- `output/profiles.sqlite` に要求 URL、最終 URL、LCP 候補、画像を持つ要素の XPath ごとの品質とスコアを保存します。再訪時は表示範囲を計算し直し、保存済みの品質を使います。旧設定は次回のアクセス時に画像品質と圧縮方式を一度再選定します。
- 70 に達しない画像、計測できない画像、アニメーション、未登録の XPath で現れた画像は、切り出し後の PNG または元画像を使用します。

### WebSocket 転送

ビューポート全体を一つの転送単位とします。代理サーバは DOM、画像、外部 CSS、フォントの準備を終えてから、全体をまとめて圧縮します。LCP 候補の一致は取得開始の条件です。LCP 要素の優先転送は行いません。

圧縮前のデータは、4 バイトのヘッダー長（ビッグエンディアン）、UTF-8 の JSON ヘッダー、リソース本文の順に格納します。ヘッダーには要求番号、rrweb の Meta と Full Snapshot、リソース ID・MIME 型・バイト数の一覧を含めます。DOM と CSS の参照先は `domtrans-resource:<ID>` に置き換えます。

クライアントは採用したデータの展開後に Blob URL を作り、DOM と CSS の参照先を解決して rrweb で再構築します。次の閲覧要求では前の Blob URL を解放します。アプリ本体の配信と代理サーバから閲覧先へのアクセスには HTTP(S) を使います。

WebSocket の採用は 3 手法の比較条件をそろえるためです。低速回線で最短の転送時間になるかは未検証です。

### 圧縮方式の選定

参照先の skp-virtual-browser と同じく、要求 URL、ブラウザのクライアント ID、WebP 品質設定（`auto`）の組み合わせごとに初回の圧縮比較を実施します。クライアント ID はブラウザの localStorage に保存します。画像の WebP 化を終えた後、同一のビューポートデータに以下の 42 候補を順番に適用します。

- gzip、deflate、deflate-raw はそれぞれレベル 0〜9
- Brotli はレベル 0〜11

サーバは圧縮後のバイト数が最小の候補を採用します。同じバイト数なら先に試した候補を選びます。初回はブラウザの開発者コンソールで全候補の形式、レベル、バイト数と採用設定を確認できます。

サーバは採用した圧縮データだけを WebSocket で送信し、ブラウザは DecompressionStream または Brotli の WebAssembly デコーダーで一度だけ展開します。

採用設定は `output/profiles.sqlite` の `compression_profiles` に保存します。再訪時は新しく取得したビューポートを保存済み設定で圧縮します。旧方式で時間を基準に選んだ設定は、該当ページへの次回アクセス時に一度だけ再選定します。

## 計測ログ

サーバのコンソールに閲覧要求ごとに 1 行の JSON（`type: "dom-timing"`）を出力します。サーバ側の時間は `server`、ブラウザ側の時間は `client` にまとめます。失敗時は取得できた計測値と `failure` を記録します。時間の単位はミリ秒です。

| フィールド | 計測範囲 |
| --- | --- |
| `requestId` / `url` | 閲覧要求の番号と入力 URL |
| `captureReason` | 保存済み XPath への一致は `lcp`、通信の安定は `networkidle2` |
| `imageCount` / `webpQualities` | 転送する画像数と画像ごとの WebP 品質。WebP 以外は `null` |
| `imageDetails` | 画像のリソース ID と転送寸法。切り出した場合は縮小後の寸法と切り出し矩形も記録 |
| `eventTransferBytes` / `externalResourceBytes` | 一括圧縮前の 4 バイトのヘッダー長と JSON ヘッダーの合計、および CSS・画像・フォントの本文バイト数 |
| `totalTransferBytes` | 送信した圧縮済みバイナリの合計バイト数。初回も再訪時も採用データ 1 件分。制御メッセージと WebSocket フレームのヘッダーを除く |
| `archiveBytes` / `compression` | 採用した圧縮済みデータのサイズと圧縮形式・レベル |
| `measuredCompression` | 圧縮比較を実施した場合は `true`、保存済み設定を使った場合は `false` |
| `server.compressionSelectionMs` / `server.compressMs` | 初回の比較全体の実経過時間、または再訪時の圧縮時間 |
| `server.requestToArchiveReadyMs` | 要求受信から圧縮済みデータの送信準備完了まで |
| `client.decompressMs` | 採用データの展開時間 |
| `server.serverRequestMs` / `server.pageLoadMs` | サーバでの要求受信からナビゲーション準備開始までと、そこから取得条件を満たすまで |
| `server.lcpMs` | LCP 候補の開始時刻 |
| `server.navigationToCaptureStartMs` / `server.requestToCaptureStartMs` | ナビゲーション開始または要求受信からビューポートの取得開始まで |
| `server.domAcquisitionMs` | ビューポート取得開始から Node.js が DOM を受け取るまで |
| `server.webpMeasurementMs` | 初回の画像品質計測にかかった時間 |
| `server.requestToSnapshotReadyMs` | 要求受信から圧縮前のビューポートデータの準備完了まで |
| `client.requestToReceiveMs` | 要求送信から圧縮データ全体の受信まで |
| `client.deserializeMs` / `client.domReconstructionMs` | イベントの JSON 解析時間と、Full Snapshot を渡してから rrweb の再構築完了通知まで |
| `client.drawAndCompositeMs` / `client.requestToDrawEndMs` | 再構築完了または要求送信から、再構築後の描画機会を経るまで |
| `roundTripTransferResidualMs` | `client.requestToReceiveMs` から `server.requestToArchiveReadyMs` を引いた値 |

描画の計測には連続する 2 回の `requestAnimationFrame` を使います。受信した画像やフォントのデコードはその後も続く場合があります。

## 制約

- ローカル環境での研究用途を前提とし、同時に利用できるクライアントは 1 タブです。ログと計測データには入力 URL が含まれます。
- 1 ファイル 24 MiB、画像のデコードは 16 メガピクセルまでです。SSIMULACRA 2 の評価には縦横とも 8 ピクセル以上必要です。
- DOM の絞り込みで兄弟要素の位置や CSS セレクタの適用が変わる場合があります。Canvas、WebGL、動画、iframe、複雑な CSS の再現は限定的です。
- ブラウザで取得した画像データを優先し、必要に応じて代理サーバがリソースを別途取得します。認証が必要なリソースやアクセス制限のある CDN では画像が欠ける場合があります。
