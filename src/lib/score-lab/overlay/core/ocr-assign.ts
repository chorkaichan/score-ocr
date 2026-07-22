/**
 * OCR の環境非依存な純ロジック（tesseract のエンジン呼び出しを含まない部分）。
 * tesseract.js の呼び出し本体は io/ocr.browser.ts が担う。
 *
 * - tesseractLangFor: Claude 検出言語（BCP47）→ tesseract 言語コード。
 * - collectWords: tesseract 結果から word ノードを平坦に集める。
 * - assignStaff: トークンを最寄り譜表へ割り当てる。
 */
import type { Staff } from './types';

/**
 * BCP47（Claude が検出した原文言語）→ tesseract 言語コード（ISO639-2/T, traineddata 名）。
 * 合唱で頻出の言語を中心にマップ。未知はラテン文字想定で eng にフォールバック。
 * ラテン文字言語には eng を併記して頑健化（`deu+eng` 等）。
 */
export function tesseractLangFor(bcp47: string): string {
  const primary = (bcp47 || '').toLowerCase().split('-')[0];
  const map: Record<string, string> = {
    de: 'deu',
    en: 'eng',
    la: 'lat',
    fr: 'fra',
    it: 'ita',
    es: 'spa',
    pt: 'por',
    nl: 'nld',
    ca: 'cat',
    ru: 'rus',
    uk: 'ukr',
    cs: 'ces',
    pl: 'pol',
    sk: 'slk',
    sl: 'slv',
    hr: 'hrv',
    sv: 'swe',
    nb: 'nor',
    no: 'nor',
    da: 'dan',
    fi: 'fin',
    hu: 'hun',
    ro: 'ron',
    el: 'ell',
    he: 'heb',
    ar: 'ara',
    ja: 'jpn',
    ko: 'kor',
    zh: 'chi_sim'
  };
  const code = map[primary];
  if (!code) return 'eng';
  if (code === 'eng') return 'eng';
  // CJK は eng を併記する: 合唱譜ではローマ字（訓令式/ヘボン式）で歌詞が印刷されることが多く、
  // その場合 jpn 単独では読めないため eng で拾う（かな/漢字譜は jpn 側が読む）。
  const cjk = new Set(['jpn', 'kor', 'chi_sim']);
  if (cjk.has(code)) return `${code}+eng`;
  // その他の非ラテン（キリル/ギリシャ/ヘブライ/アラビア）は単独。ラテン文字系は eng 併記。
  const nonLatin = new Set(['rus', 'ukr', 'ell', 'heb', 'ara']);
  return nonLatin.has(code) ? code : `${code}+eng`;
}

export interface RawWord {
  text?: string;
  confidence?: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

/** tesseract の結果から word ノードを平坦に集める（blocks 階層 / 旧 words 両対応）。 */
export function collectWords(data: unknown): RawWord[] {
  const d = data as {
    words?: RawWord[];
    blocks?: Array<{
      paragraphs?: Array<{ lines?: Array<{ words?: RawWord[] }> }>;
    }>;
  };
  if (Array.isArray(d.words) && d.words.length > 0) return d.words;
  const out: RawWord[] = [];
  for (const b of d.blocks ?? []) {
    for (const p of b.paragraphs ?? []) {
      for (const ln of p.lines ?? []) {
        for (const w of ln.words ?? []) out.push(w);
      }
    }
  }
  return out;
}

/**
 * トークンを譜表へ割り当てる。歌詞は譜表の下にあるため、
 * 「トークン上端より上にある最も近い譜表」を選ぶ。無ければ最寄り譜表。
 */
export function assignStaff(
  xCenter: number,
  yCenter: number,
  yTop: number,
  staves: Staff[]
): number | null {
  const samePage = staves;
  if (samePage.length === 0) return null;

  // 横範囲内かどうかも軽く考慮（system 幅内）
  let best: { idx: number; dist: number } | null = null;
  for (const s of samePage) {
    // トークンが譜表の下側にある場合の距離（正）
    const below = yTop - s.yBottomPx;
    let dist: number;
    if (below >= -s.lineSpacingPx) {
      // 譜表の下（少し食い込みも許容）: 近いほど良い
      dist = Math.abs(below);
    } else {
      // 譜表より上: ペナルティを付けて最寄り扱い
      dist = Math.abs(yCenter - s.yBottomPx) + 10000;
    }
    if (best === null || dist < best.dist) best = { idx: s.index, dist };
  }
  return best ? best.idx : null;
}
