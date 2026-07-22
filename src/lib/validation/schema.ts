import * as v from 'valibot';

// 楽譜PDF 逐語訳・IPA プレビュー機能
// upload-url: presigned PUT 発行リクエスト
export const scoreLabUploadUrlSchema = v.object({
  fileName: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(255)),
  fileSize: v.number(),
  turnstileToken: v.optional(v.string())
});

// generate: R2 キーと訳先言語で解析を起動（PDF 本体はリクエストに載らない）
export const scoreLabGenerateSchema = v.object({
  r2Key: v.pipe(v.string(), v.trim(), v.minLength(1)),
  // targetLang の妥当性は endpoint 側で isValidTargetLang により確認する
  targetLang: v.pipe(v.string(), v.trim(), v.minLength(1)),
  turnstileToken: v.optional(v.string())
});

// print: 構造化 JSON から印刷用 HTML を生成
const scoreLabWordSchema = v.object({
  source: v.string(),
  ipa: v.string(),
  gloss: v.string()
});

const scoreLabSegmentSchema = v.object({
  original: v.string(),
  translation: v.string(),
  words: v.array(scoreLabWordSchema)
});

// 有節歌曲の 1 節（ScoreAnalysis.Verse に対応）
const scoreLabVerseSchema = v.object({
  number: v.string(),
  segments: v.array(scoreLabSegmentSchema)
});

export const scoreLabAnalysisSchema = v.object({
  detectedSourceLanguage: v.string(),
  detectedSourceLanguageBcp47: v.string(),
  targetLanguage: v.string(),
  title: v.string(),
  fullText: v.string(),
  fullTranslation: v.string(),
  segments: v.array(scoreLabSegmentSchema),
  // 有節歌曲対応（ScoreAnalysis に追随）。旧クライアント互換のため既定値ありで受ける。
  isStrophic: v.optional(v.boolean(), false),
  verses: v.optional(v.array(scoreLabVerseSchema), [])
});

export const scoreLabPrintSchema = v.object({
  analysis: scoreLabAnalysisSchema,
  targetLang: v.pipe(v.string(), v.trim(), v.minLength(1))
});

// tts: 原文歌詞全文を Polly で mp3 合成（読み上げは原文のみ）
// maxLength はコスト濫用防止のハードキャップ（Polly は課金文字単位）
export const scoreLabTtsSchema = v.object({
  text: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(10000)),
  // 原文言語の BCP47 コード。対応可否は endpoint 側で resolveVoice により確認する
  langCode: v.pipe(v.string(), v.trim(), v.minLength(1))
});
