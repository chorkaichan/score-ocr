/**
 * オーバーレイパイプラインのオーケストレータ（ブラウザ実行）。
 *
 * Node/Bun 版 run.ts の step2–6 を結線する。step1（Claude 解析）は本番 `/api/score-lab/generate` が
 * 返す `ScoreAnalysis` をそのまま入力に使うため、ここには含めない。
 *
 * 環境非依存の core ロジックに、ブラウザ I/O 層（raster/ocr/fonts）を注入して駆動する。
 * このモジュールは +page.svelte から**動的 import** すること（SSR バンドルへネイティブ/ブラウザ専用
 * 依存が混入しないよう、browser ガード内で `await import(...)`）。
 */
import type { ScoreAnalysis } from '$lib/score-lab/types';

import { buildAnnotations } from './core/layout';
import {
  buildLyricWords,
  matchGlosses,
  matchTranslations,
  totalGlossableWords
} from './core/match';
import { tesseractLangFor } from './core/ocr-assign';
import { renderReflowedPdf } from './core/reflow';
import { renderAnnotatedPdf } from './core/render';
import { detectStaves, detectSystems, type System } from './core/staves';
import type { OcrToken, Staff } from './core/types';
import { loadFontBytes } from './io/fonts';
import { createOcrWorker, ocrPage } from './io/ocr.browser';
import { extractStripPng, rasterizePdf } from './io/raster.browser';

/** 進捗ステージ。UI 表示のラベル分岐に使う。 */
export type OverlayStage = 'rasterize' | 'detect-ocr' | 'match' | 'render';

export interface BuildOverlayOptions {
  /** 訳先言語（BCP47）。埋め込みフォント選択に使う。 */
  targetLang: string;
  /** ラスタライズ DPI。既定 200。 */
  dpi?: number;
  /** リフロー再構成するか（段間が狭い楽譜向け）。 */
  reflow: boolean;
  /** OCR 言語の明示指定（省略時は検出言語から自動決定）。 */
  ocrLang?: string;
  /** 進捗コールバック（stage, 完了数, 総数）。 */
  onProgress?: (stage: OverlayStage, done: number, total: number) => void;
}

/** 回帰突合・デバッグ用のパイプライン統計。 */
export interface OverlayStats {
  pageCount: number;
  staves: number;
  systems: number;
  tokens: number;
  lyricWords: number;
  glosses: number;
  totalGlossableWords: number;
  translations: number;
  totalSegments: number;
  annotations: number;
  ocrLang: string;
  strophic: boolean;
  /** 診断用（dev ハーネス）。有節の節→ページ分布や OCR 分布の突合に使う。 */
  debug?: {
    /** ページごとの OCR トークン数。 */
    tokensPerPage: number[];
    /** 節（verseIndex）ごとの lyricWords 数（節行クラスタリングの成否）。 */
    lyricWordsByVerse: Record<number, number>;
    /** 節ごとの全訳が解決したページ番号（重複あり・昇順）。2・3番が後段に固まっていないか。 */
    translationPagesByVerse: Record<number, number[]>;
    /** 節ごとの逐語訳が解決したページ番号のユニーク集合。 */
    glossPagesByVerse: Record<number, number[]>;
  };
}

/**
 * パイプラインを実行し、注釈付き PDF と統計を返す（回帰突合用）。
 * 公開 API の `buildOverlayPdf` はこれの薄いラッパ。
 */
export async function runOverlayPipeline(
  pdfBytes: Uint8Array,
  analysis: ScoreAnalysis,
  opts: BuildOverlayOptions
): Promise<{ pdf: Uint8Array; stats: OverlayStats }> {
  const dpi = opts.dpi ?? 200;
  const report = opts.onProgress ?? (() => {});
  const expectedVerses =
    analysis.verses && analysis.verses.length >= 2 ? analysis.verses.length : 1;
  const strophic = expectedVerses >= 2;

  // 訳先言語のフォントを先行取得（ネットワークをラスタライズ/OCR と並行させる）。
  const fontsPromise = loadFontBytes(opts.targetLang);

  // 2. ラスタライズ
  report('rasterize', 0, 1);
  const rasters = await rasterizePdf(pdfBytes, dpi, (d, t) => report('rasterize', d, t));

  // 3. 譜表検出 + 4. OCR（ページ単位・OCR 言語は検出言語から自動決定）
  const ocrLang = opts.ocrLang || tesseractLangFor(analysis.detectedSourceLanguageBcp47);
  const worker = await createOcrWorker(ocrLang);
  const allStaves: Staff[] = [];
  const allTokens: OcrToken[] = [];
  const systems: System[] = [];
  try {
    for (const r of rasters) {
      const staves = await detectStaves(r);
      const tokens = await ocrPage(worker, r, staves);
      const sys = await detectSystems(r, staves);
      allStaves.push(...staves);
      allTokens.push(...tokens);
      systems.push(...sys);
      report('detect-ocr', r.pageIndex + 1, rasters.length);
    }
  } finally {
    await worker.terminate();
  }

  // 5. 照合・配置
  report('match', 0, 1);
  const lyricWords = buildLyricWords(allTokens, allStaves, expectedVerses);
  const glosses = matchGlosses(analysis, lyricWords, systems);
  const translations = matchTranslations(analysis, lyricWords, systems);
  const annotations = buildAnnotations(allStaves, systems, lyricWords, glosses, translations);
  report('match', 1, 1);

  // 6. 描画（通常オーバーレイ or リフロー）
  report('render', 0, 1);
  const fontBytes = await fontsPromise;
  const pdf = opts.reflow
    ? await renderReflowedPdf(rasters, systems, annotations, fontBytes, extractStripPng)
    : await renderAnnotatedPdf(pdfBytes, rasters, annotations, fontBytes);
  report('render', 1, 1);

  const totalSegments = strophic
    ? analysis.verses.reduce((s, v) => s + v.segments.length, 0)
    : analysis.segments.length;

  // 診断: 節→ページ分布と OCR 分布（有節ドリフトの突合用）
  const tokensPerPage = rasters.map(
    (r) => allTokens.filter((t) => t.pageIndex === r.pageIndex).length
  );
  const lyricWordsByVerse: Record<number, number> = {};
  for (const w of lyricWords)
    lyricWordsByVerse[w.verseIndex] = (lyricWordsByVerse[w.verseIndex] ?? 0) + 1;
  const translationPagesByVerse: Record<number, number[]> = {};
  for (const t of translations) {
    (translationPagesByVerse[t.verseIndex] ??= []).push(t.pageIndex);
  }
  for (const v of Object.keys(translationPagesByVerse))
    translationPagesByVerse[+v].sort((a, b) => a - b);
  const glossPagesByVerse: Record<number, number[]> = {};
  for (const g of glosses) {
    const set = (glossPagesByVerse[g.verseIndex] ??= []);
    if (!set.includes(g.pageIndex)) set.push(g.pageIndex);
  }
  for (const v of Object.keys(glossPagesByVerse)) glossPagesByVerse[+v].sort((a, b) => a - b);

  return {
    pdf,
    stats: {
      pageCount: rasters.length,
      staves: allStaves.length,
      systems: systems.length,
      tokens: allTokens.length,
      lyricWords: lyricWords.length,
      glosses: glosses.length,
      totalGlossableWords: totalGlossableWords(analysis),
      translations: translations.length,
      totalSegments,
      annotations: annotations.length,
      ocrLang,
      strophic,
      debug: {
        tokensPerPage,
        lyricWordsByVerse,
        translationPagesByVerse,
        glossPagesByVerse
      }
    }
  };
}

/**
 * 公開 API: 楽譜 PDF バイト列と Claude 解析結果（ScoreAnalysis）から、
 * 全訳・逐語訳・IPA を重ね書きした注釈付き PDF バイト列を生成する。
 */
export async function buildOverlayPdf(
  pdfBytes: Uint8Array,
  analysis: ScoreAnalysis,
  opts: BuildOverlayOptions
): Promise<Uint8Array> {
  const { pdf } = await runOverlayPipeline(pdfBytes, analysis, opts);
  return pdf;
}
