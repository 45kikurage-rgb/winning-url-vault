# 「Coke ONだけ再解析」ボタン撤去 公開記録 - 2026-12-04

- 対象: PR #38（マージコミット f7c151c3ab25d6a42ef2cb11abb250ba1765ab0b）
- 公開経路: image-batch-release ワークフローの手動実行 #3（2026-12-04 12:04 JST）。事前に同一コミットのCI（#219）が成功済みであることを確認してから実行
- 本番確認: Worker Version ID 9c38db92-e5d5-4af4-8c4f-ee4d32a50c69。配信中の /app.js・/index.html ほか全assetが公開対象と一致、/api/status は認証ゲート（401）を維持。ログにエラーなし
- migration: 実行していない
