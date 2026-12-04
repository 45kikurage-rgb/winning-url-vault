# 未判定の画像判定の一括適用 公開記録 - 2026-12-04

- 対象: PR #37（マージコミット db5bc8aef928af3cfc0df57e3db3cc213bf31934）
- 公開経路: 専用ワークフロー .github/workflows/image-batch-release.yml
  - 実行 #1（ワークフローファイル追加コミット 4d95a9d で自動起動）は、同一コミットのCI完了待ち上限（240秒）に対しCIが8分2秒かかり CI_TIMEOUT で失敗。デプロイは行われていない。CI自体は成功（テスト全合格）
  - 実行 #2（手動実行、2026-12-04 10:35 JST 開始）が成功。リリースジョブ内テスト267件全合格、「Exact main commit CI passed」、マーカー確認済み
- 本番確認: Worker Version ID bcad7866-fcb9-4fbe-991c-d95d23097666。配信中の /app.js・/styles.css・/index.html・manifest類・アイコンが公開対象とバイト一致、/api/status は認証ゲート（401）を維持。ログにエラーなし
- migration: 実行していない
- 利用者のスマホ実機確認は公開後に実施
