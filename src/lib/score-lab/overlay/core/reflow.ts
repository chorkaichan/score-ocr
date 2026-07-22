/**
 * リフロー再構成（ラスタ方式・適応的）。
 *
 * 段間の余白が狭く注釈（全訳・逐語訳）が収まらない楽譜向けに、元ページをシステム（段）単位の
 * 全幅ストリップに切り出し、注釈に必要な余白を確保しつつ新しいページへ積み直す。1 ページに
 * 収まらないシステムは次ページ先頭へ送る（＝リフロー）。
 *
 * - **ラスタ方式**: 各ストリップは元ページ画像から切り出した PNG として貼り付ける（元PDFの内部に
 *   依存せず堅牢）。注釈はその上にベクターテキストで描く。
 * - **適応的**: システム間ギャップは「元の間隔」と「注釈に必要な間隔」の大きい方を採る
 *   （足りている所は元のまま、足りない所だけ広げる）。
 *
 * ブラウザ移植版: sharp を使わず、行インク走査は `raster.gray` を直接読む。ストリップの
 * 画像切り出し（元 `sharp.extract().png()`）は環境依存のため、PNG バイト列を返す `extractStripPng`
 * 関数を引数注入する（ブラウザでは OffscreenCanvas 実装を渡す）。
 */
import { PDFDocument } from 'pdf-lib';

import {
  type CoordCtx,
  DEFAULT_RENDER,
  drawAnnotation,
  embedAnnotationFonts,
  flowGlossRows,
  flowTranslations,
  type FontBytes,
  type GlossFlow,
  type RenderOptions,
  type TransFlow
} from './render';
import type { System } from './staves';
import type { Annotation, PageRaster } from './types';

/**
 * 元ページ画像から矩形 [0, top]–[widthPx, top+height] を切り出し PNG バイト列を返す関数。
 * ブラウザでは OffscreenCanvas で実装する（io/raster.browser.ts）。
 */
export type ExtractStripPng = (
  raster: PageRaster,
  top: number,
  height: number
) => Promise<Uint8Array>;

export interface ReflowOptions {
  /** 上下ページ余白（ページ高さに対する比率）。 */
  pageMarginRatio: number;
  /** システム間・注釈まわりの最小パディング（lineSpacing 倍相当を px で概算するための係数）。 */
  padRatio: number;
}

const DEFAULT_REFLOW: ReflowOptions = { pageMarginRatio: 0.05, padRatio: 0.6 };

interface SystemLayout {
  system: System;
  raster: PageRaster;
  /** 元ページ px でのストリップ上下端（内容のみ・タイト/フッター除く）。 */
  contentTopPx: number;
  contentBottomPx: number;
  /** ストリップ上に確保する余白（全訳ぶん）と下の余白（逐語訳ぶん）（px）。 */
  aboveNeedPx: number;
  belowNeedPx: number;
  /** ストリップと注釈の間の小パディング（px）。 */
  padPx: number;
  /** このシステムの注釈。 */
  annotations: Annotation[];
  /** 逐語訳の横並び配置: 各 gloss 注釈の実 x と副行への縦オフセット（px）。 */
  glossLayout: Map<Annotation, GlossFlow>;
  /** 全訳の配置: 各 translation 注釈の左シフト後 x と上方向スタックオフセット（px）。 */
  transLayout: Map<Annotation, TransFlow>;
}

interface Placement {
  layout: SystemLayout;
  outPageIndex: number;
  /** 出力ページ px でのストリップ上端。 */
  outTopPx: number;
}

/**
 * リフローした注釈付き PDF を生成する。
 */
export async function renderReflowedPdf(
  rasters: PageRaster[],
  systems: System[],
  annotations: Annotation[],
  fontBytes: FontBytes,
  extractStripPng: ExtractStripPng,
  renderOpts: Partial<RenderOptions> = {},
  reflowOpts: Partial<ReflowOptions> = {}
): Promise<Uint8Array> {
  const ro = { ...DEFAULT_RENDER, ...renderOpts };
  const fo = { ...DEFAULT_REFLOW, ...reflowOpts };
  const rasterByPage = new Map(rasters.map((r) => [r.pageIndex, r]));
  const base = rasters[0];
  const outCtx: CoordCtx = {
    widthPt: base.widthPt,
    heightPt: base.heightPt,
    widthPx: base.widthPx,
    heightPx: base.heightPx
  };

  const pdf = await PDFDocument.create();
  const fonts = await embedAnnotationFonts(pdf, fontBytes);

  // px→pt（ストリップ高さの pt 変換に使う）
  const sy = outCtx.heightPt / outCtx.heightPx;

  // システムを読み順に整列
  const ordered = [...systems].sort(
    (a, b) => a.pageIndex - b.pageIndex || a.top.yTopPx - b.top.yTopPx
  );

  // 注釈をシステムごとに割り当て
  const annBySystem = new Map<string, Annotation[]>();
  for (const a of annotations) {
    if (!annBySystem.has(a.systemId)) annBySystem.set(a.systemId, []);
    annBySystem.get(a.systemId)!.push(a);
  }

  // 各システムのレイアウト情報を計算
  const layouts: SystemLayout[] = [];
  for (const sys of ordered) {
    const raster = rasterByPage.get(sys.pageIndex);
    if (!raster) continue;
    const sysStaves = ordered.filter((s) => s.pageIndex === sys.pageIndex);
    const rowInk = await getRowInk(raster);
    const anns = annBySystem.get(`${sys.pageIndex}:${sys.top.index}`) ?? [];
    // 有節歌曲（節番号 > 0 の注釈あり）: 歌詞行が複数積まれるため、ストリップ下端走査で
    // 節行間の白ギャップを跨ぐ許容を広げ、最終節の歌詞まで含める（切り落とし防止）。
    const verseCount = 1 + Math.max(0, ...anns.map((a) => a.verseIndex ?? 0));
    const { top, bottom } = contentBounds(sys, sysStaves, rowInk, raster.heightPx, verseCount);

    // 注釈の必要余白（px）: 実際の描画と同じ計測でブロック高さを求める（重なり防止）
    const pad = fo.padRatio * sys.top.lineSpacingPx;
    // 全訳も文単位で 1 行・左シフト・段積みするため、そのスタック総高さを上余白に確保する
    const transAnns = anns.filter((a) => a.kind === 'translation');
    const { layout: transLayout, heightPx: transStackPx } = flowTranslations(
      transAnns,
      outCtx,
      fonts,
      ro
    );
    // 逐語訳は文単位で横並び＋折り返しするため、その総高さを下余白に確保する
    const glossAnns = anns.filter((a) => a.kind === 'gloss');
    const { layout: glossLayout, heightPx: glossStackPx } = flowGlossRows(
      glossAnns,
      outCtx,
      fonts,
      ro
    );

    layouts.push({
      system: sys,
      raster,
      contentTopPx: top,
      contentBottomPx: bottom,
      aboveNeedPx: transStackPx > 0 ? transStackPx + pad : 0,
      belowNeedPx: glossStackPx > 0 ? glossStackPx + pad : 0,
      padPx: pad,
      annotations: anns,
      glossLayout,
      transLayout
    });
  }

  // パッキング（適応的）
  const placements = packSystems(layouts, outCtx.heightPx, fo);

  // 出力ページ数
  const nOutPages = placements.reduce((m, p) => Math.max(m, p.outPageIndex), 0) + 1;
  const pages = Array.from({ length: nOutPages }, () =>
    pdf.addPage([outCtx.widthPt, outCtx.heightPt])
  );

  const marginPx = fo.pageMarginRatio * outCtx.heightPx;

  // 各ストリップ画像と注釈を描画
  for (const pl of placements) {
    const { layout } = pl;
    const page = pages[pl.outPageIndex];
    const stripTop = Math.max(0, Math.round(layout.contentTopPx));
    const stripH = Math.min(
      layout.raster.heightPx - stripTop,
      Math.round(layout.contentBottomPx - layout.contentTopPx)
    );
    if (stripH <= 0) continue;

    // ストリップ＋注釈（上=全訳・下=逐語訳）がページに収まらない場合は**ストリップだけを縮小**して
    // 収める（注釈フォントは縮めず可読性を保つ）。併記譜（furusato: 10 段でほぼ全ページ高）で、
    // ストリップ下部（伴奏・歌詞）がページ外に切れて「歌詞が消える」／逐語訳がページ外へ出るのを防ぐ。
    const availStripPx = outCtx.heightPx - 2 * marginPx - layout.aboveNeedPx - layout.belowNeedPx;
    const scale = availStripPx > 0 && stripH > availStripPx ? availStripPx / stripH : 1;
    const scaledStripPx = stripH * scale;
    const scaledWpt = outCtx.widthPt * scale;
    const xOffPt = (outCtx.widthPt - scaledWpt) / 2;
    const xOffPx = (outCtx.widthPx * (1 - scale)) / 2;

    // ストリップ画像を切り出して（必要なら縮小して）貼り付け
    const stripPng = await extractStripPng(layout.raster, stripTop, stripH);
    const img = await pdf.embedPng(stripPng);
    const yPt = outCtx.heightPt - (pl.outTopPx + scaledStripPx) * sy;
    page.drawImage(img, { x: xOffPt, y: yPt, width: scaledWpt, height: scaledStripPx * sy });

    // 注釈を（縮小後の）ストリップ境界に再アンカーして描画。x は音楽の縮小・センタリングに合わせて
    // スケール、y は縮小ストリップの上（全訳）／下（逐語訳）へ。フォントサイズはスケールしない。
    for (const ann of layout.annotations) {
      const gl = ann.kind === 'gloss' ? layout.glossLayout.get(ann) : undefined;
      const tf = ann.kind === 'translation' ? layout.transLayout.get(ann) : undefined;
      const srcX = gl ? gl.xPx : tf ? tf.xPx : ann.anchorXPx;
      const anchorXPx = xOffPx + srcX * scale;
      const anchorYPx =
        ann.kind === 'translation'
          ? pl.outTopPx - layout.padPx - (tf ? tf.upPx : 0)
          : pl.outTopPx + scaledStripPx + layout.padPx + (gl ? gl.rowPx : 0);
      drawAnnotation(page, outCtx, { ...ann, anchorXPx, anchorYPx }, fonts, ro, 0);
    }
  }

  return pdf.save();
}

/** ページのグレースケール行インク（暗画素数）配列を返す（raster.gray を使用）。 */
function getRowInk(raster: PageRaster): Int32Array {
  const data = raster.gray;
  const W = raster.widthPx;
  const H = raster.heightPx;
  const rowInk = new Int32Array(H);
  for (let y = 0; y < H; y++) {
    let c = 0;
    const b = y * W;
    for (let x = 0; x < W; x++) if (data[b + x] < 185) c++;
    rowInk[y] = c;
  }
  return rowInk;
}

/**
 * システムの内容ストリップ上下端（px）を求める。
 * 上端: システム最上段の上へ、白行に達するまで走査（クレフ・高音符を含む）。
 * 下端: 最下段の下へ、白行に達するまで走査（歌詞を含む）。
 * 隣接システムの中点で頭打ちし、他システムの食い込みを防ぐ。
 */
function contentBounds(
  sys: System,
  sysStaves: System[],
  rowInk: Int32Array,
  height: number,
  verseCount = 1
): { top: number; bottom: number } {
  const idx = sysStaves.indexOf(sys);
  const prev = idx > 0 ? sysStaves[idx - 1] : null;
  const next = idx < sysStaves.length - 1 ? sysStaves[idx + 1] : null;
  const whiteMax = Math.max(1, Math.floor(sys.top.lineSpacingPx * 0.4)); // ほぼ白とみなす閾値
  const upLimit = prev ? Math.floor((prev.bottom.yBottomPx + sys.top.yTopPx) / 2) : 0;
  const downLimit = next ? Math.ceil((sys.bottom.yBottomPx + next.top.yTopPx) / 2) : height - 1;

  let top = Math.round(sys.top.yTopPx);
  while (top > upLimit && rowInk[top] > whiteMax) top--;

  // 下端: バス歌詞は五線との間に小さな白間隔を挟むため、最初の白行で止めると歌詞を切り落とす
  // （＝Bass の歌詞が消える）。白ギャップを一定幅（歌詞までの隙間ぶん）まで許容して走査を続け、
  // 最後にインクのあった行（＝歌詞下端）まで含める。歌詞より下の大きな白帯に達したら終了。
  // 有節歌曲では節行が複数積まれ、行間の白ギャップを跨ぐ必要があるため許容を広げる。
  const start = Math.round(sys.bottom.yBottomPx);
  const gapMul = verseCount >= 2 ? 1.8 + 0.8 * verseCount : 1.8;
  const gapTol = Math.ceil(sys.bottom.lineSpacingPx * gapMul); // 五線→歌詞／節行間を跨ぐ許容白ギャップ
  let lastInk = start;
  for (let y = start; y < downLimit; y++) {
    if (rowInk[y] > whiteMax) lastInk = y;
    else if (y - lastInk > gapTol) break;
  }
  const bottom = Math.min(downLimit, lastInk + Math.ceil(sys.bottom.lineSpacingPx * 0.3));

  return { top: Math.max(upLimit, top), bottom };
}

/**
 * システムを出力ページへ積む（適応的）。
 * システム間ギャップ = max(元の間隔, 下側必要 + 次の上側必要)。収まらなければ次ページへ。
 */
function packSystems(
  layouts: SystemLayout[],
  pageHeightPx: number,
  fo: ReflowOptions
): Placement[] {
  const margin = fo.pageMarginRatio * pageHeightPx;
  const placements: Placement[] = [];
  let outPage = 0;
  let cursor = margin; // 現在の「次に置ける y（この上に前システムの下余白まで消費済み）」
  let prev: SystemLayout | null = null;

  for (const layout of layouts) {
    const stripH = layout.contentBottomPx - layout.contentTopPx;

    // このストリップ上端 = cursor + このシステムの上側必要余白（前システムとの間）
    let gapAbove = layout.aboveNeedPx;
    if (prev) {
      const needed = prev.belowNeedPx + layout.aboveNeedPx;
      // 同一元ページで隣接なら元の間隔も考慮（適応的）
      const sameSrcAdjacent = prev.system.pageIndex === layout.system.pageIndex;
      const originalGap = sameSrcAdjacent
        ? Math.max(0, layout.contentTopPx - prev.contentBottomPx)
        : 0;
      gapAbove = Math.max(needed, originalGap) - prev.belowNeedPx;
      gapAbove = Math.max(gapAbove, layout.aboveNeedPx);
    }

    let stripTop = cursor + gapAbove;
    // 収まらなければ次ページ
    if (
      placements.some((p) => p.outPageIndex === outPage) &&
      stripTop + stripH + layout.belowNeedPx > pageHeightPx - margin
    ) {
      outPage++;
      cursor = margin;
      stripTop = cursor + layout.aboveNeedPx;
    }

    placements.push({ layout, outPageIndex: outPage, outTopPx: stripTop });
    cursor = stripTop + stripH + layout.belowNeedPx;
    prev = layout;
  }

  return placements;
}
