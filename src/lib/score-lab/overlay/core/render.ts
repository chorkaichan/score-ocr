/**
 * pdf-lib で元 PDF に Annotation を描画する。px（左上原点）→ pt（左下原点）変換を行い、
 * フォントを埋め込む（subset）。原文は既に譜面上にあるため描画しない。
 */
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, type PDFFont, type PDFPage, rgb } from 'pdf-lib';

import type { Annotation, PageRaster } from './types';

export interface RenderOptions {
  /** 全訳のフォントサイズ（pt）。 */
  translationSize: number;
  /** 逐語訳（訳語）のフォントサイズ（pt）。 */
  glossSize: number;
  /** IPA のフォントサイズ（pt）。 */
  ipaSize: number;
  /** 各注釈の背後に白背景を敷くか（可読性向上）。 */
  whiteBackdrop: boolean;
}

/**
 * 埋め込むフォントのバイト列。Node/Bun 版の `fs.readFileSync(path)` の代替で、
 * ブラウザでは fetch したフォント（Charis SIL 等）のバイト列を渡す。
 * pdf-lib のサブセット埋め込みは glyf outline の TTF が必須（CFF/OpenType は字形欠落）。
 */
export interface FontBytes {
  /** 訳文・逐語訳フォント（訳先言語をカバーする TTF）。 */
  targetFontBytes: Uint8Array;
  /** IPA フォント（Charis SIL 等）。 */
  ipaFontBytes: Uint8Array;
  /**
   * 訳文フォントをサブセット埋め込みするか（既定 true）。
   * pdf-lib のサブセットは CJK フォントで字形を落とす（実測: Noto CFF も Zen glyf も欠落）ため、
   * CJK 訳先は `false`（全埋め込み）にする。IPA フォント（Charis SIL）は常にサブセット。
   */
  subsetTarget?: boolean;
}

export const DEFAULT_RENDER: RenderOptions = {
  // 可読性優先で大きめに設定する。フォントサイズを先に決め、reflow の余白（aboveNeed/belowNeed）は
  // 実際の描画ブロック高さ（measureBlockPx / flow の heightPx）から算出して**フォントに追随**させる
  // （フォントを余白に合わせて縮小することはしない）。大きくするとページ数が増える。
  translationSize: 7,
  glossSize: 7,
  ipaSize: 7,
  whiteBackdrop: true
};

/**
 * フォントサイズの基準ページ高さ（pt）。A4 相当。`DEFAULT_RENDER` の pt 値はこの高さのページで
 * その pt で表示される想定。ページ pt 寸法がこれと違う PDF でも視覚的なサイズを揃えるため、
 * 実サイズは `configuredPt × (ページ高さ / この基準)` にスケールする（`fontScale`）。
 * 例: lieder.pdf はページが 2887pt と大きい（スキャン系で 1pt≒1px）ため、20pt 指定でも
 * 見た目が小さくなっていた。相対化により lieder では約 3.4 倍に拡大され richte/sicut と揃う。
 */
const REFERENCE_PAGE_HEIGHT_PT = 842;

/** ページ寸法に応じたフォント倍率（基準 A4 で 1.0）。 */
function fontScale(ctx: CoordCtx): number {
  return ctx.heightPt / REFERENCE_PAGE_HEIGHT_PT;
}

const COLOR = {
  translation: rgb(0.09, 0.18, 0.55),
  gloss: rgb(0.05, 0.38, 0.12),
  ipa: rgb(0.42, 0.42, 0.42),
  backdrop: rgb(1, 1, 1)
};

/** px→pt 変換に必要なページ寸法（元ページ＝出力ページで共通に使える）。 */
export interface CoordCtx {
  widthPt: number;
  heightPt: number;
  widthPx: number;
  heightPx: number;
}

/** 埋め込み済みフォント一式。 */
export interface AnnotationFonts {
  targetFont: PDFFont;
  ipaFont: PDFFont;
}

/** pdf-lib ドキュメントに注釈用フォント（訳語・IPA）をサブセット埋め込みする。 */
export async function embedAnnotationFonts(
  pdf: PDFDocument,
  fb: FontBytes
): Promise<AnnotationFonts> {
  pdf.registerFontkit(fontkit);
  const targetFont = await pdf.embedFont(fb.targetFontBytes, { subset: fb.subsetTarget ?? true });
  const ipaFont = await pdf.embedFont(fb.ipaFontBytes, { subset: true });
  return { targetFont, ipaFont };
}

export async function renderAnnotatedPdf(
  pdfBytes: Uint8Array,
  rasters: PageRaster[],
  annotations: Annotation[],
  fontBytes: FontBytes,
  opts: Partial<RenderOptions> = {}
): Promise<Uint8Array> {
  const o = { ...DEFAULT_RENDER, ...opts };
  const pdf = await PDFDocument.load(pdfBytes);
  const fonts = await embedAnnotationFonts(pdf, fontBytes);
  const pages = pdf.getPages();

  const rasterByPage = new Map(rasters.map((r) => [r.pageIndex, r]));

  // 逐語訳を文単位で横並びに流す: 同一システム帯（ページ＋アンカー y）ごとに配置を算出
  const glossFlow = new Map<Annotation, GlossFlow>();
  const bands = new Map<string, Annotation[]>();
  for (const ann of annotations) {
    if (ann.kind !== 'gloss') continue;
    const key = `${ann.pageIndex}:${Math.round(ann.anchorYPx)}`;
    if (!bands.has(key)) bands.set(key, []);
    bands.get(key)!.push(ann);
  }
  for (const [, group] of bands) {
    const raster = rasterByPage.get(group[0].pageIndex);
    if (!raster) continue;
    const { layout } = flowGlossRows(group, raster, fonts, o);
    for (const [a, v] of layout) glossFlow.set(a, v);
  }

  // 全訳も文単位で 1 行・左シフト・段積み（システム上部の帯ごと）
  const transFlow = new Map<Annotation, TransFlow>();
  const transBands = new Map<string, Annotation[]>();
  for (const ann of annotations) {
    if (ann.kind !== 'translation') continue;
    const key = `${ann.pageIndex}:${Math.round(ann.anchorYPx)}`;
    if (!transBands.has(key)) transBands.set(key, []);
    transBands.get(key)!.push(ann);
  }
  for (const [, group] of transBands) {
    const raster = rasterByPage.get(group[0].pageIndex);
    if (!raster) continue;
    const { layout } = flowTranslations(group, raster, fonts, o);
    for (const [a, v] of layout) transFlow.set(a, v);
  }

  for (const ann of annotations) {
    const page = pages[ann.pageIndex];
    const raster = rasterByPage.get(ann.pageIndex);
    if (!page || !raster) continue;
    if (ann.kind === 'gloss') {
      const gl = glossFlow.get(ann);
      // gloss は流し込んだ実 x に付け替え、副行ぶん下へずらす
      const drawn = gl ? { ...ann, anchorXPx: gl.xPx } : ann;
      drawAnnotation(page, raster, drawn, fonts, o, gl?.rowPx ?? 0);
    } else {
      const tf = transFlow.get(ann);
      // 全訳は左シフト後の x に付け替え、段積みぶん上へずらす（growUp）
      const drawn = tf ? { ...ann, anchorXPx: tf.xPx } : ann;
      drawAnnotation(page, raster, drawn, fonts, o, -(tf?.upPx ?? 0));
    }
  }

  return pdf.save();
}

/**
 * 1 注釈を描画する。座標は ctx（元ページ寸法）で px→pt 変換する。
 * yOffsetPx は元ページ px 座標に加える縦オフセット（リフローでストリップ移動分を渡す）。
 */
export function drawAnnotation(
  page: PDFPage,
  ctx: CoordCtx,
  ann: Annotation,
  fonts: AnnotationFonts,
  o: RenderOptions,
  yOffsetPx = 0
) {
  const { targetFont, ipaFont } = fonts;
  const sx = ctx.widthPt / ctx.widthPx;
  const sy = ctx.heightPt / ctx.heightPx;
  const toPtX = (xPx: number) => xPx * sx;
  const toPtY = (yPx: number) => ctx.heightPt - (yPx + yOffsetPx) * sy; // 上下反転＋オフセット

  const fontFor = (kind: 'target' | 'ipa') => (kind === 'ipa' ? ipaFont : targetFont);
  const fs = fontScale(ctx); // ページ寸法に応じた相対スケール（大判 PDF で小さく見える問題を解消）
  const sizeFor = (kind: 'target' | 'ipa') =>
    (ann.kind === 'translation' ? o.translationSize : kind === 'ipa' ? o.ipaSize : o.glossSize) *
    fs;
  const colorFor = (kind: 'target' | 'ipa') =>
    ann.kind === 'translation' ? COLOR.translation : kind === 'ipa' ? COLOR.ipa : COLOR.gloss;

  const maxSize = Math.max(...ann.lineFonts.map((f) => sizeFor(f)));
  const lineHeight = maxSize * 1.2;

  const anchorXPt = toPtX(ann.anchorXPx);
  const anchorYPt = toPtY(ann.anchorYPx);

  // 訳文は譜表幅に合わせて折り返す
  const staffWidthPt = ctx.widthPt; // クランプは後段で
  const drawLines: { text: string; kind: 'target' | 'ipa' }[] = [];
  for (let i = 0; i < ann.lines.length; i++) {
    const kind = ann.lineFonts[i];
    if (ann.kind === 'translation') {
      // 折り返し幅は（左シフト後の）起点 x から右端まで。逐語訳と同様、収まる文は 1 行で描き、
      // 全幅でも収まらない長文のみ折り返す（固定の 260pt キャップは廃止）。
      const maxW = staffWidthPt - anchorXPt - 6;
      for (const seg of wrapText(ann.lines[i], fontFor(kind), sizeFor(kind), maxW)) {
        drawLines.push({ text: seg, kind });
      }
    } else {
      drawLines.push({ text: ann.lines[i], kind });
    }
  }

  const n = drawLines.length;
  drawLines.forEach((dl, i) => {
    const size = sizeFor(dl.kind);
    const font = fontFor(dl.kind);
    const textW = safeWidth(font, dl.text, size);

    let x = ann.centerX ? anchorXPt - textW / 2 : anchorXPt;
    x = Math.max(2, Math.min(x, ctx.widthPt - textW - 2));

    let baseline: number;
    if (ann.growUp) {
      // 上へ伸ばす: 最終行が anchor 直上、先頭行が最上部
      baseline = anchorYPt + (n - 1 - i) * lineHeight;
    } else {
      // 下へ伸ばす: 先頭行が anchor 直下
      baseline = anchorYPt - size - i * lineHeight;
    }
    baseline = Math.max(2, Math.min(baseline, ctx.heightPt - size - 2));

    if (o.whiteBackdrop) {
      page.drawRectangle({
        x: x - 0.6,
        y: baseline - size * 0.22,
        width: textW + 1.2,
        height: size * 1.02,
        color: COLOR.backdrop,
        opacity: 0.82
      });
    }
    page.drawText(dl.text, { x, y: baseline, size, font, color: colorFor(dl.kind) });
  });
}

/**
 * 注釈ブロックの高さ（px）を、実際の描画と同じ折り返しロジックで見積る。
 * リフローの余白（aboveNeed/belowNeed）算出に使い、描画と一致させて重なりを防ぐ。
 */
export function measureBlockPx(
  ann: Annotation,
  ctx: CoordCtx,
  fonts: AnnotationFonts,
  o: RenderOptions
): number {
  const sx = ctx.widthPt / ctx.widthPx;
  const sy = ctx.heightPt / ctx.heightPx;
  const fs = fontScale(ctx); // ページ寸法に応じた相対スケール（大判 PDF で小さく見える問題を解消）
  const sizeFor = (kind: 'target' | 'ipa') =>
    (ann.kind === 'translation' ? o.translationSize : kind === 'ipa' ? o.ipaSize : o.glossSize) *
    fs;
  const fontFor = (kind: 'target' | 'ipa') => (kind === 'ipa' ? fonts.ipaFont : fonts.targetFont);
  const maxSize = Math.max(...ann.lineFonts.map(sizeFor));
  const lineHeightPt = maxSize * 1.2;
  const anchorXPt = ann.anchorXPx * sx;
  let n = 0;
  for (let i = 0; i < ann.lines.length; i++) {
    const kind = ann.lineFonts[i];
    if (ann.kind === 'translation') {
      const maxW = ctx.widthPt - anchorXPt - 6;
      n += wrapText(ann.lines[i], fontFor(kind), sizeFor(kind), maxW).length;
    } else {
      n += 1;
    }
  }
  return (n * lineHeightPt) / sy;
}

/** 注釈の最大行幅（px）。横方向デコリジョンの重なり判定に使う。 */
export function measureWidthPx(
  ann: Annotation,
  ctx: CoordCtx,
  fonts: AnnotationFonts,
  o: RenderOptions
): number {
  const sx = ctx.widthPt / ctx.widthPx;
  const fs = fontScale(ctx); // ページ寸法に応じた相対スケール（大判 PDF で小さく見える問題を解消）
  const sizeFor = (kind: 'target' | 'ipa') =>
    (ann.kind === 'translation' ? o.translationSize : kind === 'ipa' ? o.ipaSize : o.glossSize) *
    fs;
  const fontFor = (kind: 'target' | 'ipa') => (kind === 'ipa' ? fonts.ipaFont : fonts.targetFont);
  let maxWpt = 0;
  for (let i = 0; i < ann.lines.length; i++) {
    maxWpt = Math.max(
      maxWpt,
      safeWidth(fontFor(ann.lineFonts[i]), ann.lines[i], sizeFor(ann.lineFonts[i]))
    );
  }
  return maxWpt / sx;
}

/** 逐語訳 1 語ぶんの配置結果（帯内の実 x と、副行への縦オフセット px）。 */
export interface GlossFlow {
  /** セル左端の x（px）。 */
  xPx: number;
  /** 副行への縦オフセット（px, 下方向）。 */
  rowPx: number;
}

/**
 * 同じ帯（同一システムの下）に置く逐語訳を、**文（セグメント）単位で横並びに流す**。
 * 各文の全訳開始 x（`anchorXPx`）を起点に読み順でセルを左→右に並べ、帯の右端を超えたら次の副行へ
 * 折り返す。同一帯に複数の文が来る場合は、文ブロックを縦に積んで重ならないようにする。
 *
 * 起点が右寄り（後段から歌い出す文など）だと右側の幅が足りず不要な折り返しが増える。文ブロックは
 * 帯内で行ごとに縦積みされ他文と横で衝突しないため、**必要なぶんだけ起点を左へずらして 1 行に収める**
 * （全幅でも収まらない場合のみ左マージンから折り返す）。
 * @returns 各注釈の配置（x と縦オフセット）と、スタック全体の高さ（px, リフローの下余白算出用）。
 */
export function flowGlossRows(
  anns: Annotation[],
  ctx: CoordCtx,
  fonts: AnnotationFonts,
  o: RenderOptions
): { layout: Map<Annotation, GlossFlow>; heightPx: number } {
  const layout = new Map<Annotation, GlossFlow>();
  if (anns.length === 0) return { layout, heightPx: 0 };
  const gapPx = Math.max(4, ctx.widthPx * 0.006); // セル間の水平ギャップ
  const leftMarginPx = ctx.widthPx * 0.02; // 左端マージン（左シフトの下限）
  const maxRightPx = ctx.widthPx * 0.98; // 折り返しの右端
  const rowStepPx = Math.max(1, ...anns.map((a) => measureBlockPx(a, ctx, fonts, o)));

  // 節（verseIndex）ごとに 1 つの連続バンドを作る。各節はその節の全セグメントの語を読み順で
  // 横に流し（右端で副行へ折り返し）、節バンドを縦に積む。これにより「1番/2番/3番」がそれぞれ
  // 連続した同じ行群に収まり、節が y 方向でバラけない。非有節は 1 バンド（従来と実質同一）。
  const byVerse = new Map<number, Annotation[]>();
  for (const a of anns) {
    const v = a.verseIndex ?? 0;
    if (!byVerse.has(v)) byVerse.set(v, []);
    byVerse.get(v)!.push(a);
  }
  const verses = [...byVerse.keys()].sort((a, b) => a - b);

  let baseRow = 0; // 帯内で消費済みの副行数（節バンドを縦に積む）
  for (const v of verses) {
    const items = byVerse.get(v)!;
    // 節内は セグメント→読み順 で連続に並べる
    items.sort(
      (a, b) =>
        (a.segmentIndex ?? 0) - (b.segmentIndex ?? 0) ||
        (a.orderInSegment ?? 0) - (b.orderInSegment ?? 0)
    );
    const widths = items.map((it) => measureWidthPx(it, ctx, fonts, o));
    const totalWidthPx = widths.reduce((s, w) => s + w, 0) + gapPx * Math.max(0, items.length - 1);
    // 起点: この節の最左アンカー（最初のセグメント開始 x）。右にはみ出すなら左へシフト。
    let startXPx = Math.min(...items.map((it) => it.anchorXPx));
    if (startXPx + totalWidthPx > maxRightPx) {
      startXPx = Math.max(leftMarginPx, maxRightPx - totalWidthPx);
    }
    let cursorX = startXPx;
    let row = 0;
    for (let k = 0; k < items.length; k++) {
      const it = items[k];
      const wPx = widths[k];
      if (cursorX > startXPx && cursorX + wPx > maxRightPx + 0.5) {
        row++;
        cursorX = startXPx;
      }
      layout.set(it, { xPx: cursorX, rowPx: (baseRow + row) * rowStepPx });
      cursorX += wPx + gapPx;
    }
    baseRow += row + 1; // 次の節は 1 行下から
  }
  return { layout, heightPx: baseRow * rowStepPx };
}

/** 全訳 1 文ぶんの配置（左シフト後の x と、growUp スタックの上方向オフセット px）。 */
export interface TransFlow {
  /** 行の左端 x（px）。 */
  xPx: number;
  /** 上方向へのスタックオフセット（px, growUp の段積み）。 */
  upPx: number;
}

/**
 * 全訳（文）を配置する。有節歌曲では節を上→下（1番→…）に積む。同じ節の複数セグメントは同一行に
 * x アンカー順で並べ、**各セグメントは必ず 1 行に収まるよう左シフト**する（語中で折り返さない）。
 * 直前と重なって 1 行に入らない場合のみ、その節の中で**副行へ送る**（窮屈な語中折り返しを防ぐ）。
 * 通常は 1 節 1 行（Im Walde 等）。
 * @returns 各全訳の配置（x と上方向オフセット）と、スタック全体の高さ（px, リフローの上余白算出用）。
 */
export function flowTranslations(
  anns: Annotation[],
  ctx: CoordCtx,
  fonts: AnnotationFonts,
  o: RenderOptions
): { layout: Map<Annotation, TransFlow>; heightPx: number } {
  const layout = new Map<Annotation, TransFlow>();
  if (anns.length === 0) return { layout, heightPx: 0 };
  const leftMarginPx = ctx.widthPx * 0.02;
  const maxRightPx = ctx.widthPx * 0.98;
  const gapPx = Math.max(4, ctx.widthPx * 0.006);
  const sy = ctx.heightPt / ctx.heightPx;
  const lineHeightPx = (o.translationSize * fontScale(ctx) * 1.2) / sy;
  const rowGapPx = lineHeightPx * 0.35; // 節行間の小さな縦間隔
  const rowStepPx = lineHeightPx + rowGapPx;

  const byVerse = new Map<number, Annotation[]>();
  for (const a of anns) {
    const v = a.verseIndex ?? 0;
    if (!byVerse.has(v)) byVerse.set(v, []);
    byVerse.get(v)!.push(a);
  }
  const verses = [...byVerse.keys()].sort((a, b) => a - b);

  // 上から数えたグローバル行番号を割り当てる（節ブロックは連続し、節内で溢れたら副行へ）。
  const rowOf = new Map<Annotation, number>();
  const xOf = new Map<Annotation, number>();
  let globalRow = 0;
  for (const v of verses) {
    const items = byVerse
      .get(v)!
      .sort((a, b) => (a.segmentIndex ?? 0) - (b.segmentIndex ?? 0) || a.anchorXPx - b.anchorXPx);
    let cursorX = leftMarginPx;
    let firstOnRow = true;
    for (const it of items) {
      const wPx = measureWidthPx(it, ctx, fonts, o);
      // 必ず 1 行に収まる x（アンカー寄り／右端に収まるよう左シフト／下限は左マージン）。
      const fitX = Math.max(leftMarginPx, Math.min(it.anchorXPx, maxRightPx - wPx));
      if (!firstOnRow && fitX < cursorX) {
        // 直前セグメントと重なる → 副行へ送る（語中折り返しをしない）
        globalRow++;
        cursorX = leftMarginPx;
      }
      const x = Math.min(Math.max(fitX, cursorX), Math.max(leftMarginPx, maxRightPx - wPx));
      xOf.set(it, x);
      rowOf.set(it, globalRow);
      cursorX = x + wPx + gapPx;
      firstOnRow = false;
    }
    globalRow++; // 次の節は次の行から
  }
  const totalRows = globalRow;
  // growUp: 上から数えた行ほど上（大きい upPx）に。
  for (const [it, r] of rowOf) {
    layout.set(it, { xPx: xOf.get(it)!, upPx: (totalRows - 1 - r) * rowStepPx });
  }
  return { layout, heightPx: totalRows * rowStepPx };
}

/** 埋め込みフォントに無いグリフで drawText が落ちないよう、幅計算を保護。 */
function safeWidth(font: PDFFont, text: string, size: number): number {
  try {
    return font.widthOfTextAtSize(text, size);
  } catch {
    return text.length * size * 0.6;
  }
}

/** 最大幅（pt）で折り返し。日本語など空白なし言語も文字単位で折る。 */
function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  if (maxWidth <= 10) return [text];
  const lines: string[] = [];
  let cur = '';
  for (const ch of text) {
    const trial = cur + ch;
    if (safeWidth(font, trial, size) > maxWidth && cur) {
      lines.push(cur);
      cur = ch;
    } else {
      cur = trial;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}
