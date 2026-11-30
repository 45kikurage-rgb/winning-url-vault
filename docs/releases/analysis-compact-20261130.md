# Analysis compaction release - 2026-11-30

- 対象コミット: 8ea9cd225f7523955bc9331b8d8852090e96a08f（PR #36 のマージコミット）
- 目的: 解析JSONに含まれる商品画像の控え（productImageDataUri・imageBase64）が D1 の大半（実測 7.52GB）を占めていたため、保存経路を統一して落とし、既存分を定期処理で少しずつ回収する。あわせて画面の定期更新を変化時だけにし、読み取りを軽くする。
- 変更: src/core.js、src/index.js、src/usage.js、src/analysis-cleanup.js（新規）、public/app.js、package.json、README.md、tests/analysis-compact.test.mjs（新規）。版数 0.10.0 → 0.11.0
- migration: 実行しない（スキーマ変更なし）
- 認証の仕組みの変更: なし
- リリース方法: この文書と専用ワークフロー（.github/workflows/compact-release.yml）を main へ追加し、専用ワークフローの実行成功と本番の配信ファイル一致を確認する。公開後、定期処理が毎分100件ずつ既存分を回収する（約22,600件・約4時間の見込み）。
