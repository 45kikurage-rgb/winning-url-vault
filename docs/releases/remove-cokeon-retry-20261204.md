# 「Coke ONだけ再解析」ボタンの撤去 - 2026-12-04

利用者指示（2026-12-04）: 未判定の受信内容の見出し横にある「Coke ONだけ再解析」ボタンを無くし、未判定の受信内容部分を見やすくする。

## 変更

- `public/index.html`: 見出し行から `retryCokeon` ボタンを削除（「再解析」ボタンは残す）。説明文の表示幅が広がる
- `public/app.js`: `retryCokeon` のクリック処理を削除
- サーバー側（/api/unresolved/retry の target:"cokeon" 受け口）は無変更。画面からの導線だけを外す

## 確認

- app.js の構文確認済み。public/・src/ に retryCokeon の参照が残っていないことを確認
- 公開は image-batch-release ワークフローの手動実行を流用する（main全体を検査・テストして公開し、配信ファイルの一致を検証する仕組みのため）。公開後に記録文書を別途追加する
