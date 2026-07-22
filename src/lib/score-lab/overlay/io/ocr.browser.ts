/**
 * ブラウザ I/O 層: tesseract.js による OCR。
 *
 * Node/Bun 版（scripts/score-lab-overlay/ocr.ts）と同じ tesseract.js エンジンを使う（精度差なし）。
 * 純ロジック（言語決定・word 収集・staff 割当）は core/ocr-assign.ts に分離済み。ここでは
 * ワーカー生成と、ラスタの元 RGBA 画素（ImageData）を渡した recognize 呼び出しだけを担う。
 *
 * traineddata は tesseract.js の既定（CDN 取得）を使う。self-host 化は将来の最適化（設計 §9-2）。
 */
import { createWorker, type Worker } from 'tesseract.js';

import { assignStaff, collectWords, type RawWord } from '../core/ocr-assign';
import type { OcrToken, PageRaster, Staff } from '../core/types';

/**
 * OCR ワーカーを生成。lang は tesseract の言語コード（例 "deu+eng"）。
 * traineddata のダウンロードに失敗した場合は eng にフォールバックする。
 */
export async function createOcrWorker(lang = 'eng'): Promise<Worker> {
  try {
    return await createWorker(lang);
  } catch (err) {
    if (lang !== 'eng') {
      console.warn(`OCR 言語 "${lang}" の読み込みに失敗。eng にフォールバックします。`, err);
      return createWorker('eng');
    }
    throw err;
  }
}

/**
 * 1 ページを OCR し、語トークン列（staff 割当て済み）を返す。
 * @param staves 同ページの検出済み譜表（割当てに使用）。
 */
export async function ocrPage(
  worker: Worker,
  raster: PageRaster,
  staves: Staff[]
): Promise<OcrToken[]> {
  // tesseract.js の入力型（ImageLike）は ImageData を含まないため、元 RGBA 画素を OffscreenCanvas に
  // 描き直して渡す（ImageLike は OffscreenCanvas を受け付ける）。
  const canvas = new OffscreenCanvas(raster.widthPx, raster.heightPx);
  const octx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
  octx.putImageData(
    new ImageData(new Uint8ClampedArray(raster.source), raster.widthPx, raster.heightPx),
    0,
    0
  );
  const { data } = await worker.recognize(canvas, {}, { blocks: true });

  const tokens: OcrToken[] = [];
  const rawWords: RawWord[] = collectWords(data);
  for (const w of rawWords) {
    const text = (w.text ?? '').trim();
    if (!text) continue;
    const { x0, y0, x1, y1 } = w.bbox;
    const xCenterPx = (x0 + x1) / 2;
    const yCenterPx = (y0 + y1) / 2;
    tokens.push({
      pageIndex: raster.pageIndex,
      text,
      xLeftPx: x0,
      yTopPx: y0,
      xRightPx: x1,
      yBottomPx: y1,
      xCenterPx,
      yCenterPx,
      conf: w.confidence ?? 0,
      staffIndex: assignStaff(xCenterPx, yCenterPx, y0, staves)
    });
  }
  return tokens;
}
