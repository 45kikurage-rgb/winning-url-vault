# Analysis compaction publication - 2026-11-30

- 対象: PR #36（マージコミット 8ea9cd225f7523955bc9331b8d8852090e96a08f）、版数 0.11.0
- 公開経路: 専用ワークフロー .github/workflows/compact-release.yml、実行 46410372720 が成功（2026-11-30 20:33 JST 開始）
- 本番確認: 配信中の /app.js が公開対象とバイト一致、/api/status は認証ゲート（401）を維持
- 容量の実測（公開前 → 2026-12-01 00:06 JST 確認）:
  - D1 file_size: 7,670,452,224 bytes → 168,759,296 bytes
  - items.analysis_json 合計: 約7.52GB → 14,996,449 bytes
  - imageBase64 を持つ行: 20,210件 → 0件
  - productImageDataUri を持つ行: 22,643件 → 2,433件（定期回収が継続中、完了見込みは確認時点から約25分後）
- migration: 実行していない
