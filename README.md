# score-ocr

楽譜 PDF から歌詞を抽出し、**全文訳・逐語訳・IPA 発音記号**を生成する SvelteKit アプリです。出力は次の 2 形式から選べます。

- **対訳シート** — 訳・逐語訳・発音を別レイアウトに組んだシート HTML（ブラウザ印刷で PDF 化）
- **元楽譜に重ね書き** — 元の楽譜 PDF の余白に訳・逐語訳・発音を直接書き込んだ PDF（**ブラウザ内で生成**）

加えて、原文歌詞の**音声読み上げ（mp3）**（AWS Polly・対応言語のみ）に対応します。

> このリポジトリは合唱ライブラリ [Choral Lib](https://chorallib.com) の `score-lab` 機能を、スタンドアロンの OSS アプリとして切り出したものです。

## デモの流れ

1. 楽譜 PDF（最大 15MB）をアップロード
2. Claude（Anthropic Files API）が歌詞を抽出し、訳・逐語訳・IPA を構造化 JSON で生成
3. 選んだ出力形式に応じて、対訳シート HTML またはオーバーレイ PDF を生成

## アーキテクチャ

```
ブラウザ
  │  ① PDF を presigned PUT で R2 に直接アップロード
  ▼
Cloudflare R2 (一時オブジェクト score-lab/tmp/*.pdf)
  │  ② /api/score-lab/generate が R2 → Anthropic Files API へストリーム転送
  ▼
Claude (Anthropic)  ──▶  ScoreAnalysis (JSON)
  │
  ├─ 対訳シート:  /api/score-lab/print が決定論的に HTML を生成
  └─ 重ね書き:    ブラウザ内で buildOverlayPdf() が
                  ラスタライズ(pdf.js) → 譜表検出 → OCR(tesseract.js)
                  → 照合 → レイアウト → pdf-lib で描画
```

重ね書き（オーバーレイ）パイプラインの詳細は `src/lib/score-lab/overlay/` を参照してください。処理はすべてブラウザ内で完結し、生成物はサーバーに永続化されません。

- 重い依存（`sharp` は使わず `OffscreenCanvas`、`tesseract.js`、`pdfjs-dist`）は動的 import で分離し、Worker バンドルには含めません。
- OCR の traineddata は既定 CDN から取得します。
- CJK / IPA 描画用フォントは `static/score-lab/fonts/`（Zen Maru Gothic・Charis SIL）を全埋め込みで使用します。

## 技術スタック

- **フレームワーク**: SvelteKit 2 / Svelte 5
- **デプロイ**: Cloudflare Workers（`@sveltejs/adapter-cloudflare`）
- **CSS**: Tailwind CSS v4 + shadcn-svelte（bits-ui）
- **バリデーション**: Valibot
- **PDF**: pdf.js（ラスタライズ）+ pdf-lib（描画）
- **OCR**: tesseract.js
- **LLM**: Anthropic Claude（Files API + 構造化出力）
- **音声**: AWS Polly
- **ストレージ**: Cloudflare R2（S3 互換 presigned URL）
- **ボット対策**: Cloudflare Turnstile

## セットアップ

前提: [Bun](https://bun.sh/)（または npm/pnpm）。

```bash
bun install
cp .env.example .env   # 実値を設定
bun run dev            # http://localhost:5173
```

### 必要な外部サービスと環境変数

`.env.example` を参照してください。主に以下が必要です。

| 変数                                                                                     | 用途                                      | 必須         |
| ---------------------------------------------------------------------------------------- | ----------------------------------------- | ------------ |
| `ANTHROPIC_API_KEY`                                                                      | 楽譜解析（Claude + Files API）            | ○            |
| `CLOUDFLARE_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET_NAME` | PDF の一時アップロード先 R2               | ○            |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY`                                            | ボット対策（`vite dev` では検証スキップ） | 本番のみ     |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_REGION`                             | 音声読み上げ（Polly）                     | 音声機能のみ |

> R2 バケットには `score-lab/tmp/` を自動失効させる**ライフサイクルルール**の設定を推奨します。generate は成功・失敗いずれでも一時オブジェクトを削除しますが、途中中断時の保険になります。

## 開発コマンド

```bash
bun run dev       # 開発サーバー
bun run build     # 本番ビルド
bun run preview   # ビルド成果物のプレビュー
bun run check     # 型チェック（svelte-check）
bun run lint      # prettier --check + eslint
bun run format    # prettier --write
bun run deploy    # build + wrangler deploy
```

### オーバーレイ回帰ハーネス（開発用）

`/overlay-dev` に、オーバーレイパイプラインを固定サンプルで実行して統計を確認する回帰ハーネスがあります。参照アセットは `static/score-lab/dev/` に置き、代表 2 件（`sicut`=ラテン語 / `furusato`=日本語）を同梱しています。追加のサンプルを置く場合はそのディレクトリに `<base>.pdf` と `<base>.analysis.json` を配置してください。

## デプロイ（Cloudflare Workers）

```bash
# 本番シークレットを登録
wrangler secret put ANTHROPIC_API_KEY
wrangler secret put CLOUDFLARE_ACCOUNT_ID
wrangler secret put R2_ACCESS_KEY_ID
wrangler secret put R2_SECRET_ACCESS_KEY
wrangler secret put R2_BUCKET_NAME
wrangler secret put TURNSTILE_SITE_KEY
wrangler secret put TURNSTILE_SECRET_KEY
wrangler secret put AWS_ACCESS_KEY_ID
wrangler secret put AWS_SECRET_ACCESS_KEY
wrangler secret put AWS_REGION

bun run deploy
```

`wrangler.toml` の `name` は必要に応じて変更してください。

## ライセンス

MIT（`LICENSE` 参照）。同梱フォント・pdf.js アセットは別ライセンスで配布されます（`static/score-lab/fonts/LICENSES.md` および `static/score-lab/pdfjs/` 内の各 LICENSE を参照）。
