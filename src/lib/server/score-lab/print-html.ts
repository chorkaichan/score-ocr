/**
 * Claude の構造化 JSON から印刷用 HTML を生成する決定論的な純関数。
 * AI は使わず、レイアウト・エスケープ・フォント差し込みをアルゴリズムで行う。
 * 出力は独立した完全な HTML ドキュメント（iframe srcdoc でプレビュー、ブラウザ印刷で PDF 化）。
 */
import { IPA_CSS_STACK, resolveFontConfig } from '$lib/score-lab/languages';
import type { ScoreAnalysis } from '$lib/score-lab/types';

export interface PrintOptions {
  /** 訳先言語の BCP47 コード（フォント／dir 解決に使う）。 */
  targetLangCode: string;
}

/** HTML 特殊文字をエスケープ（Claude 出力は信頼しない）。 */
function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Google Fonts の <link> 群を生成（family 名の空白は + に変換、重複排除）。 */
function buildFontLinks(families: string[]): string {
  const uniq = [...new Set(families.filter(Boolean))];
  if (uniq.length === 0) return '';
  const query = uniq.map((f) => `family=${f.replace(/ /g, '+')}`).join('&');
  return (
    '<link rel="preconnect" href="https://fonts.googleapis.com">' +
    '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
    `<link href="https://fonts.googleapis.com/css2?${query}&display=swap" rel="stylesheet">`
  );
}

/** 逐語訳 1 セグメントの HTML。空の ipa/gloss は段を省略（欠損耐性）。 */
function renderSegment(seg: ScoreAnalysis['segments'][number], srcDir: 'ltr' | 'rtl'): string {
  const words = seg.words
    .map((w) => {
      const src = escapeHtml(w.source);
      const ipa = w.ipa?.trim() ? `<span class="w-ipa">${escapeHtml(w.ipa)}</span>` : '';
      const gloss = w.gloss?.trim() ? `<span class="w-gloss">${escapeHtml(w.gloss)}</span>` : '';
      return `<span class="word"><span class="w-src">${src}</span>${ipa}${gloss}</span>`;
    })
    .join('');
  const trans = seg.translation?.trim()
    ? `<div class="seg-trans">${escapeHtml(seg.translation)}</div>`
    : '';
  return `<div class="segment"><div class="line" dir="${srcDir}">${words}</div>${trans}</div>`;
}

/** \n 区切りテキストを段落 HTML に変換。 */
function renderParagraphs(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.trim() ? `<p>${escapeHtml(line)}</p>` : '<p class="blank"></p>'))
    .join('');
}

/**
 * 構造化 JSON から完全な印刷用 HTML ドキュメントを生成する。
 */
export function buildPrintHtml(analysis: ScoreAnalysis, opts: PrintOptions): string {
  const srcFont = resolveFontConfig(analysis.detectedSourceLanguageBcp47);
  const tgtFont = resolveFontConfig(opts.targetLangCode);

  const fontLinks = buildFontLinks([
    ...srcFont.googleFamilies,
    ...tgtFont.googleFamilies,
    'Charis SIL',
    'Gentium Plus'
  ]);

  const title = analysis.title?.trim() || '楽譜 対訳・発音';
  const metaLine = `${escapeHtml(analysis.detectedSourceLanguage)} → ${escapeHtml(analysis.targetLanguage)}`;

  const segmentsHtml = analysis.segments.map((s) => renderSegment(s, srcFont.dir)).join('');

  const css = `
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body {
      margin: 0; padding: 24px;
      font-family: ${tgtFont.cssStack};
      color: #111; line-height: 1.6; font-size: 15px;
    }
    header { border-bottom: 2px solid #222; padding-bottom: 12px; margin-bottom: 20px; }
    h1 { font-size: 22px; margin: 0 0 4px; font-family: ${srcFont.cssStack}; }
    .meta { color: #666; font-size: 13px; }
    h2 { font-size: 16px; margin: 24px 0 8px; border-left: 4px solid #333; padding-left: 8px; }
    section.original { font-family: ${srcFont.cssStack}; }
    section.original p, section.translation p { margin: 0 0 2px; }
    p.blank { height: 0.6em; margin: 0; }
    .segment { margin: 0 0 14px; }
    .line { display: flex; flex-wrap: wrap; align-items: flex-start; }
    .word { display: inline-flex; flex-direction: column; align-items: flex-start; margin: 0 .7em .5em 0; }
    .w-src { font-weight: 600; font-family: ${srcFont.cssStack}; }
    .w-ipa { font-size: .82em; color: #555; font-family: ${IPA_CSS_STACK}; }
    .w-gloss { font-size: .85em; color: #111; font-family: ${tgtFont.cssStack}; }
    .seg-trans { margin: .25em 0 0; color: #333; font-style: italic; font-family: ${tgtFont.cssStack}; }
    .print-bar { margin-bottom: 20px; }
    .print-bar button {
      font: inherit; padding: 8px 16px; border: 1px solid #333; border-radius: 6px;
      background: #333; color: #fff; cursor: pointer;
    }
    @page { size: A4; margin: 18mm 16mm; }
    @media print {
      body { padding: 0; }
      .no-print { display: none !important; }
      .segment { break-inside: avoid; }
      h1, h2 { break-after: avoid; }
    }
  `;

  return `<!doctype html>
<html lang="${escapeHtml(opts.targetLangCode)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
${fontLinks}
<style>${css}</style>
</head>
<body>
<div class="print-bar no-print"><button type="button" onclick="window.print()">PDF として印刷 / 保存</button></div>
<header>
  <h1>${escapeHtml(title)}</h1>
  <div class="meta">${metaLine}</div>
</header>

<h2>歌詞（原文）</h2>
<section class="original" dir="${srcFont.dir}">${renderParagraphs(analysis.fullText)}</section>

<h2>全文訳</h2>
<section class="translation">${renderParagraphs(analysis.fullTranslation)}</section>

<h2>逐語訳・発音（IPA）</h2>
<section class="interlinear">${segmentsHtml}</section>

<script>
  // フォント読み込み完了を待ってから印刷（親が iframe.contentWindow.print() する場合の保険）
  if (document.fonts && document.fonts.ready) { document.fonts.ready.then(function () {}); }
</script>
</body>
</html>`;
}
