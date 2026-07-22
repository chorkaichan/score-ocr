/**
 * ブラウザ I/O 層: PDF ラスタライズ。
 *
 * Node/Bun 版（scripts/score-lab-overlay/rasterize.ts）の `pdfjs-dist/legacy` + `@napi-rs/canvas` +
 * node_modules 内 cMap を、ブラウザの pdfjs 通常 build + OffscreenCanvas + self-host cMap に置き換える。
 * 精度に関わるラスタライズエンジン（pdfjs）は両環境で同一。
 *
 * このモジュールはブラウザ専用（OffscreenCanvas / import.meta ?url を使う）。SSR で import しないこと
 * （pipeline から動的 import され、+page.svelte 側で browser ガードする）。
 */
import * as pdfjs from 'pdfjs-dist';
// worker はビルド時に別チャンクとして emit させ、URL を workerSrc に渡す（バンドルに混ぜない）。
import PdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

import type { PageRaster } from '../core/types';

pdfjs.GlobalWorkerOptions.workerSrc = PdfjsWorkerUrl;

// CJK（日本語 CID フォント）を描画するには cMap が必須。無いとひらがな/漢字が欠落する
// （ローマ字併記譜でひらがなだけが「消える」原因）。pdfjs 同梱の cmaps / standard_fonts を
// static/score-lab/pdfjs/ へ self-host して絶対 URL で渡す。
const CMAP_URL = '/score-lab/pdfjs/cmaps/';
const STD_FONT_URL = '/score-lab/pdfjs/standard_fonts/';

/**
 * PDF バイト列を DPI 指定でページごとにラスタライズし、CV 用グレースケール（gray）と
 * OCR/ストリップ用の元 RGBA（source）を保持した PageRaster 配列を返す。
 * @param dpi 既定 200。座標精度と処理時間・メモリのトレードオフ。
 * @param onPage ページ完了ごとのコールバック（進捗表示用）。
 */
export async function rasterizePdf(
  pdfBytes: Uint8Array,
  dpi = 200,
  onPage?: (done: number, total: number) => void
): Promise<PageRaster[]> {
  // pdfjs は data の内部バッファを detach（所有権移譲）するため、呼び出し元の配列を
  // 後段（pdf-lib）でも使えるようコピーを渡す。
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: STD_FONT_URL
  });
  const doc = await loadingTask.promise;

  const scale = dpi / 72;
  const pages: PageRaster[] = [];

  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp1 = page.getViewport({ scale: 1 }); // ポイント寸法
    const viewport = page.getViewport({ scale });

    const widthPx = Math.ceil(viewport.width);
    const heightPx = Math.ceil(viewport.height);
    const canvas = new OffscreenCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d', {
      willReadFrequently: true
    }) as OffscreenCanvasRenderingContext2D;
    // 白背景（透明部分が黒くならないよう）
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, widthPx, heightPx);

    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      canvasContext: ctx as unknown as CanvasRenderingContext2D,
      viewport
    }).promise;

    const { data } = ctx.getImageData(0, 0, widthPx, heightPx); // RGBA
    const source = new Uint8ClampedArray(data); // 元画素を保持（OCR/ストリップ切り出し用）
    const gray = toGray(data, widthPx, heightPx);

    pages.push({
      pageIndex: n - 1,
      widthPt: vp1.width,
      heightPt: vp1.height,
      widthPx,
      heightPx,
      dpi,
      gray,
      source
    });

    page.cleanup();
    onPage?.(n, doc.numPages);
  }

  await loadingTask.destroy();
  return pages;
}

/**
 * RGBA 画素 → 1ch グレースケール（Rec.709 輝度）。sharp の `.grayscale().raw()` 相当。
 * 楽譜は白地×黒インクの高コントラスト 2 値画像で、検出側の判定はすべて相対しきい値のため
 * 輝度係数の微差に頑健（設計 §6.1）。
 */
export function toGray(rgba: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
  const gray = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; p < gray.length; i += 4, p++) {
    gray[p] = (rgba[i] * 0.2126 + rgba[i + 1] * 0.7152 + rgba[i + 2] * 0.0722) | 0;
  }
  return gray;
}

/**
 * 元ページ画像から矩形 [0, top]–[widthPx, top+height] を切り出し PNG バイト列を返す。
 * リフローのストリップ貼り付け（pdf-lib embedPng）に使う。sharp.extract().png() の代替。
 * 全幅切り出しなので RGBA 行は連続しており slice で取り出せる。
 */
export async function extractStripPng(
  raster: PageRaster,
  top: number,
  height: number
): Promise<Uint8Array> {
  const w = raster.widthPx;
  const t = Math.max(0, Math.min(raster.heightPx, Math.round(top)));
  const h = Math.max(1, Math.min(raster.heightPx - t, Math.round(height)));
  const stripData = raster.source.slice(t * w * 4, (t + h) * w * 4);
  const imageData = new ImageData(stripData, w, h);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
  ctx.putImageData(imageData, 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}
