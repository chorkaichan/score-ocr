/**
 * Claude の言語解析（きれいな語順リスト）と OCR トークン（ノイジー・音節単位・SATB 反復）を
 * 突き合わせ、各語・各文に画像座標を与える。
 *
 * 設計:
 *  - まず OCR トークンから「歌詞帯（各譜表の下側）」のトークンだけを選別（音符・タイトル等を除外）。
 *  - 音節をハイフン連結で単語にマージ（浄書譜では単語内の音節はハイフンで結ばれ、単語境界には無い）。
 *  - 全訳: 各セグメントが属するシステム（段）を IDF 重み付き投票で解決し、そのシステム上に置く。
 *  - 逐語訳: 各語を対応歌詞へ厳密照合するのはやめ、**文単位**でその全訳と同じシステム下部へまとめる。
 *    横並び・折り返しの座標決定は render 側。歌詞との 1 対 1 照合が無いため OCR の成否に関わらず全語
 *    配置される（欠損ゼロ）。
 */
import type { ScoreAnalysis, Segment } from '$lib/score-lab/types';

import type { System } from './staves';
import type { OcrToken, Staff } from './types';

/** 歌詞帯とみなす、譜表下端からの最大距離（lineSpacing 倍）。 */
const LYRIC_BAND_GAP = 3.5;
/** 譜表下端より上への食い込み許容（lineSpacing 倍）。 */
const LYRIC_BAND_ABOVE = 0.3;
/** 語一致とみなす類似度しきい値（システム解決＝流れに影響する箇所で使用・厳しめ）。 */
const SIM_THRESHOLD = 0.6;

/** マージ後の 1 歌詞語（画像座標）。 */
export interface LyricWord {
  text: string;
  normalized: string;
  pageIndex: number;
  staffIndex: number;
  /** 有節歌曲での節番号（0=1番）。非有節は常に 0。譜表下の歌詞行を y でクラスタした順位。 */
  verseIndex: number;
  /** 最初の音節の左端 x。 */
  xStartPx: number;
  /** 最初の音節の中心 x（gloss アンカー）。 */
  xCenterPx: number;
  yTopPx: number;
  yBottomPx: number;
  /** 読み順の通し番号。 */
  order: number;
}

/** 逐語訳の配置（1 語ぶん）。x 位置は持たず、所属文（segment）とシステム、横並びの起点 x のみ。 */
export interface GlossPlacement {
  /** 有節歌曲の節番号（0=1番）。非有節は 0。 */
  verseIndex: number;
  /** 所属セグメント番号（節内）。 */
  segmentIndex: number;
  /** セグメント内の読み順（横並びの左→右順）。 */
  orderInSegment: number;
  source: string;
  ipa: string;
  gloss: string;
  pageIndex: number;
  /** 配置先システムの最下段（バス）譜表 index。システム帯の特定に使う。 */
  staffIndex: number;
  /** 横並びの起点 x（＝所属文の全訳開始 x）。 */
  startXPx: number;
}

/** 全訳（文）の配置。 */
export interface TranslationPlacement {
  /** 有節歌曲の節番号（0=1番）。非有節は 0。 */
  verseIndex: number;
  segmentIndex: number;
  translation: string;
  pageIndex: number;
  /** アンカーとするシステムの譜表 index（システム特定用。通常は最上段）。 */
  staffIndex: number;
  /** 全訳の左端 x（システム内で「始まりの語」＝最も左の出現の左端）。 */
  anchorXPx: number;
}

/**
 * かな（ひらがな・カタカナ）→ローマ字（ヘボン式）変換。
 * 日本語譜はローマ字で印刷されることが多いが、Claude は source をかなで返すことがあるため、
 * 照合前に両者をローマ字へ寄せて一致させる（かな譜・漢字譜はこの変換を経ず後段でかな/漢字保持）。
 */
function kanaToRomaji(s: string): string {
  // カタカナ→ひらがなに寄せる
  const hira = s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  const two: Record<string, string> = {
    きゃ: 'kya',
    きゅ: 'kyu',
    きょ: 'kyo',
    しゃ: 'sha',
    しゅ: 'shu',
    しょ: 'sho',
    ちゃ: 'cha',
    ちゅ: 'chu',
    ちょ: 'cho',
    にゃ: 'nya',
    にゅ: 'nyu',
    にょ: 'nyo',
    ひゃ: 'hya',
    ひゅ: 'hyu',
    ひょ: 'hyo',
    みゃ: 'mya',
    みゅ: 'myu',
    みょ: 'myo',
    りゃ: 'rya',
    りゅ: 'ryu',
    りょ: 'ryo',
    ぎゃ: 'gya',
    ぎゅ: 'gyu',
    ぎょ: 'gyo',
    じゃ: 'ja',
    じゅ: 'ju',
    じょ: 'jo',
    びゃ: 'bya',
    びゅ: 'byu',
    びょ: 'byo',
    ぴゃ: 'pya',
    ぴゅ: 'pyu',
    ぴょ: 'pyo'
  };
  const one: Record<string, string> = {
    あ: 'a',
    い: 'i',
    う: 'u',
    え: 'e',
    お: 'o',
    か: 'ka',
    き: 'ki',
    く: 'ku',
    け: 'ke',
    こ: 'ko',
    が: 'ga',
    ぎ: 'gi',
    ぐ: 'gu',
    げ: 'ge',
    ご: 'go',
    さ: 'sa',
    し: 'shi',
    す: 'su',
    せ: 'se',
    そ: 'so',
    ざ: 'za',
    じ: 'ji',
    ず: 'zu',
    ぜ: 'ze',
    ぞ: 'zo',
    た: 'ta',
    ち: 'chi',
    つ: 'tsu',
    て: 'te',
    と: 'to',
    だ: 'da',
    ぢ: 'ji',
    づ: 'zu',
    で: 'de',
    ど: 'do',
    な: 'na',
    に: 'ni',
    ぬ: 'nu',
    ね: 'ne',
    の: 'no',
    は: 'ha',
    ひ: 'hi',
    ふ: 'fu',
    へ: 'he',
    ほ: 'ho',
    ば: 'ba',
    び: 'bi',
    ぶ: 'bu',
    べ: 'be',
    ぼ: 'bo',
    ぱ: 'pa',
    ぴ: 'pi',
    ぷ: 'pu',
    ぺ: 'pe',
    ぽ: 'po',
    ま: 'ma',
    み: 'mi',
    む: 'mu',
    め: 'me',
    も: 'mo',
    や: 'ya',
    ゆ: 'yu',
    よ: 'yo',
    ら: 'ra',
    り: 'ri',
    る: 'ru',
    れ: 're',
    ろ: 'ro',
    わ: 'wa',
    ゐ: 'i',
    ゑ: 'e',
    を: 'o',
    ん: 'n',
    ー: ''
  };
  let out = '';
  for (let i = 0; i < hira.length; i++) {
    const ch = hira[i];
    if (ch === 'っ') {
      // 促音: 次の子音を重ねる（次がかなでなければ無視）
      const nextRomaji = two[hira.slice(i + 1, i + 3)] || one[hira[i + 1]] || '';
      if (nextRomaji) out += nextRomaji[0];
      continue;
    }
    const pair = two[hira.slice(i, i + 2)];
    if (pair) {
      out += pair;
      i++;
      continue;
    }
    out += one[ch] ?? ch; // かな以外はそのまま
  }
  return out;
}

/**
 * 発音区別符・大小・非文字を除去して正規化。かな source はローマ字化して照合を揃える
 * （ローマ字表記譜対応）。漢字はそのまま残す（漢字表記譜の照合用）。
 */
export function normalize(s: string): string {
  // かなは合成形（NFC）でローマ字化する（NFD だと濁点が分離して ぎ→き 等に化ける）。
  return (
    kanaToRomaji(s.normalize('NFC'))
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '') // 結合発音区別符
      .replace(/[ſ]/g, 's') // ロング s
      .toLowerCase()
      // ラテン英字・数字・ラテン拡張に加え、漢字を残す（かなはローマ字化済み）。
      .replace(/[^a-z0-9À-ɏ㐀-鿿]/g, '')
  );
}

/** ダッシュ/伸ばし（音節連結・メリスマ延長）トークンか。 */
function isConnector(text: string): boolean {
  return /^[-–—_.·‿=~]+$/.test(text.trim());
}

/** テキスト端にハイフンを含む（"-si", "de-rat" 等）か。 */
function hasEdgeHyphen(text: string): { head: boolean; tail: boolean } {
  const t = text.trim();
  return { head: /^[-–—]/.test(t), tail: /[-–—]$/.test(t) };
}

/**
 * 2 語の類似度 0–1。完全一致 / prefix（メリスマ分割語頭）/ bigram Dice /
 * 正規化 Levenshtein の最大を採る。Dice は 1 文字置換や短語に厳しいため、OCR 崩れ
 * （独語 "böse"→"bdse" 等）を拾えるよう編集距離ベースを併用する。
 */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  // 一方が他方の接頭辞（メリスマで分割された語頭にヒットさせる）
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let score = diceBigram(a, b);
  if (long.startsWith(short) && short.length >= 2) {
    score = Math.max(score, 0.85 * (short.length / long.length) + 0.15);
  }
  return Math.max(score, levenshteinSim(a, b));
}

/** 正規化 Levenshtein 類似度 0–1（1 − 編集距離/最大長）。 */
function levenshteinSim(a: string, b: string): number {
  const d = levenshtein(a, b);
  return 1 - d / Math.max(a.length, b.length);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  const cur = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur.slice();
  }
  return prev[n];
}

function diceBigram(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const bg = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ma = bg(a);
  const mb = bg(b);
  let inter = 0;
  for (const [g, c] of ma) inter += Math.min(c, mb.get(g) ?? 0);
  return (2 * inter) / (a.length - 1 + (b.length - 1));
}

/** 純粋な節番号トークン（"1", "2.", "3)" 等）か。有節時に行頭の番号を除去するのに使う。 */
function isVerseNumber(text: string): boolean {
  return /^[0-9]{1,2}[.)]?$/.test(text.trim());
}

/**
 * 1 譜表下の歌詞行トークンを y でクラスタリングし、節（1番→2番→…）の行に分割する。
 * 行内トークンの y はほぼ揃い、行間は 1 テキスト行ぶん（>0.7×lineSpacing）空くことを利用する。
 * @returns y 昇順（上→下＝節番号順）の行配列。
 */
function clusterRows(toks: OcrToken[], lineSpacing: number): OcrToken[][] {
  const sorted = [...toks].sort((a, b) => a.yCenterPx - b.yCenterPx);
  const gapThresh = lineSpacing * 0.7;
  const rows: OcrToken[][] = [];
  let cur: OcrToken[] = [];
  let prevY = -Infinity;
  for (const t of sorted) {
    if (cur.length > 0 && t.yCenterPx - prevY > gapThresh) {
      rows.push(cur);
      cur = [];
    }
    cur.push(t);
    prevY = t.yCenterPx;
  }
  if (cur.length > 0) rows.push(cur);
  return rows;
}

/**
 * 1 行（＝1 譜表・1 節）のトークンを x 昇順でハイフン結合し、単語を words に追加する。
 * @param verseIndex この行の節番号（0=1番）。
 * @param skipNumbers 行頭の節番号トークンを除去するか（有節時 true）。
 */
function mergeRow(
  toks: OcrToken[],
  verseIndex: number,
  words: Omit<LyricWord, 'order'>[],
  skipNumbers: boolean
): void {
  const sorted = [...toks].sort((a, b) => a.xLeftPx - b.xLeftPx);
  let cur: OcrToken[] = [];
  let prevRealTail = false; // 直前の実音節が末尾ハイフンを持つ
  let sawConnectorSincePrev = false;

  const flush = () => {
    if (cur.length === 0) return;
    const first = cur[0];
    const text = cur
      .map((t) => t.text.replace(/[-–—_]/g, ''))
      .join('')
      .trim();
    const norm = normalize(text);
    if (norm) {
      words.push({
        text,
        normalized: norm,
        pageIndex: first.pageIndex,
        staffIndex: first.staffIndex as number,
        verseIndex,
        xStartPx: first.xLeftPx,
        xCenterPx: first.xCenterPx,
        yTopPx: Math.min(...cur.map((t) => t.yTopPx)),
        yBottomPx: Math.max(...cur.map((t) => t.yBottomPx))
      });
    }
    cur = [];
  };

  for (const t of sorted) {
    if (isConnector(t.text)) {
      sawConnectorSincePrev = true; // 単語内連結を維持
      continue;
    }
    // 有節時は行頭の節番号（"1." 等）を語に含めない
    if (skipNumbers && cur.length === 0 && isVerseNumber(t.text)) continue;
    const edge = hasEdgeHyphen(t.text);
    // 直前の実音節と連結しているか: 間にダッシュがあった / 直前が末尾ハイフン / 今が先頭ハイフン
    const connected = sawConnectorSincePrev || prevRealTail || edge.head;
    if (cur.length > 0 && !connected) {
      flush(); // 単語境界
    }
    cur.push(t);
    prevRealTail = edge.tail;
    sawConnectorSincePrev = false;
  }
  flush();
}

/**
 * OCR トークンから歌詞帯を選別し、音節を単語にマージして LyricWord 列（読み順）を作る。
 * @param expectedVerses 有節歌曲の節数（>=2 で節行クラスタリングを有効化）。
 *   1 のときは従来どおり（1 譜表 1 行前提・全語 verseIndex=0）。
 */
export function buildLyricWords(
  tokens: OcrToken[],
  staves: Staff[],
  expectedVerses = 1
): LyricWord[] {
  const staffByKey = new Map<string, Staff>();
  for (const s of staves) staffByKey.set(`${s.pageIndex}:${s.index}`, s);

  // 歌詞帯トークンのみ（割当て譜表の下側・帯内）。有節時は 3 行ぶん下まで帯を広げる。
  const bandGap = expectedVerses >= 2 ? LYRIC_BAND_GAP + 1.4 * expectedVerses : LYRIC_BAND_GAP;
  const lyric = tokens.filter((t) => {
    if (t.staffIndex == null) return false;
    const s = staffByKey.get(`${t.pageIndex}:${t.staffIndex}`);
    if (!s) return false;
    const below = t.yCenterPx - s.yBottomPx;
    return below >= -LYRIC_BAND_ABOVE * s.lineSpacingPx && below <= bandGap * s.lineSpacingPx;
  });

  // (page, staff) ごとにグループ化
  const groups = new Map<string, OcrToken[]>();
  for (const t of lyric) {
    const k = `${t.pageIndex}:${t.staffIndex}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(t);
  }

  const strophic = expectedVerses >= 2;
  const words: Omit<LyricWord, 'order'>[] = [];
  for (const [k, toks] of groups) {
    if (!strophic) {
      mergeRow(toks, 0, words, false); // 従来どおり（1 行前提）
      continue;
    }
    const staff = staffByKey.get(k)!;
    const rows = clusterRows(toks, staff.lineSpacingPx);
    rows.forEach((rowToks, verseIndex) => mergeRow(rowToks, verseIndex, words, true));
  }

  // 読み順: page → staffIndex（上→下）→ verseIndex（節順）→ x
  words.sort(
    (a, b) =>
      a.pageIndex - b.pageIndex ||
      a.staffIndex - b.staffIndex ||
      a.verseIndex - b.verseIndex ||
      a.xStartPx - b.xStartPx
  );
  return words.map((w, i) => ({ ...w, order: i }));
}

/** セグメント解決結果: 属するシステムと、アンカーに使えた語（正規化）。 */
interface SegmentResolution {
  system: System;
  /** アンカー x の基準にする語（そのシステムに存在する最初の語）。 */
  norm: string;
}

/**
 * 各セグメントが属するシステムを解決する（システム単位・投票方式）。
 *
 * トークン単位の前進カーソルは、頻出語（"und" 等）が前段の同語に早期一致し、後段の逐語訳が前段へ
 * 重複描画される問題を起こす（二重合唱では同一システム内で各声部が同歌詞を反復するため単語 1 個では
 * システムを特定できない）。そこで **セグメントの語を IDF（出現システム数の逆数）で重み付けして
 * システムに投票**し、`sysCursor`（単調前進・後方へは戻らない）以降で「重み付き得点が最大級の
 * 最も早いシステム」を選ぶ。固有語（errette/anima 等）が効き、共通語（und/ad 等・多数システムに出現）は
 * 弱まるので、
 *  - 後段が前段のシステムへ戻って重複することがない（流れの保証）
 *  - 反復の多い楽譜（模倣書法）でも固有語で正しい開始システムに定まる
 * @param ordered 読み順に並べたシステム。
 * @returns セグメントと同順・同長。各要素は解決結果、未解決は null。
 */
function resolveSegmentSystems(
  segments: Segment[],
  lyricWords: LyricWord[],
  ordered: System[]
): (SegmentResolution | null)[] {
  // 各システム（ordered index）に属する歌詞語
  const idxOf = new Map<string, number>();
  ordered.forEach((sys, i) =>
    sys.staves.forEach((st) => idxOf.set(`${st.pageIndex}:${st.index}`, i))
  );
  const sysWords: LyricWord[][] = ordered.map(() => []);
  for (const w of lyricWords) {
    const i = idxOf.get(`${w.pageIndex}:${w.staffIndex}`);
    if (i !== undefined) sysWords[i].push(w);
  }
  const hasWord = (s: number, norm: string) =>
    sysWords[s].some((w) => similarity(norm, w.normalized) >= SIM_THRESHOLD);
  // 冒頭語補正用の近似完全一致（≥0.9）。緩い一致（例: 冠詞 "den" ≈ "denn" は dice で 0.8）で
  // 前段へ誤って寄るのを防ぐため、フレーズ開始判定はほぼ完全一致に限る。
  const hasNearExact = (s: number, norm: string) =>
    sysWords[s].some((w) => similarity(norm, w.normalized) >= 0.9);

  // IDF 重み: 出現システム数が少ない語ほど大きい（固有語を重視、共通語を弱める）
  const allNorms = new Set<string>();
  for (const seg of segments)
    for (const w of seg.words) {
      const n = normalize(w.source);
      if (n) allNorms.add(n);
    }
  const df = new Map<string, number>();
  for (const n of allNorms) {
    let c = 0;
    for (let s = 0; s < ordered.length; s++) if (hasWord(s, n)) c++;
    df.set(n, Math.max(1, c));
  }
  const weight = (n: string) => 1 / (df.get(n) ?? 1);

  const result: (SegmentResolution | null)[] = new Array(segments.length).fill(null);
  let sysCursor = 0;
  segments.forEach((seg, si) => {
    const norms = [...new Set(seg.words.map((w) => normalize(w.source)).filter(Boolean))];
    if (norms.length === 0) return;
    // sysCursor 以降の全システムを対象に重み付き得点（前方限定＝流れを保証）
    let best = 0;
    const scores: number[] = new Array(ordered.length).fill(0);
    for (let s = sysCursor; s < ordered.length; s++) {
      let sc = 0;
      for (const n of norms) if (hasWord(s, n)) sc += weight(n);
      scores[s] = sc;
      if (sc > best) best = sc;
    }
    if (best <= 0) return; // 未解決

    // (1) 全語スコアが最大級（>= 0.7×best）の最も早いシステム＝従来の開始段（through-composed で頑健）。
    let sFull = -1;
    for (let s = sysCursor; s < ordered.length; s++) {
      if (scores[s] >= best * 0.7) {
        sFull = s;
        break;
      }
    }
    if (sFull < 0) return;

    // (2) フレーズ冒頭補正（模倣書法のみ）: 模倣書法（フーガ的）では同一テキストを複数声部が時間差で
    //     歌うため、全語スコアのピーク（＝固有語が出そろう段）がフレーズ末尾側に寄る（例: sicut の
    //     "ita desiderat anima mea…" は anima/mea/te/deus が後段に集まり sFull が bar41 付近になる）。
    //     この場合はフレーズを**最初に歌い出す段**へ寄せたい。
    //     ただし二重合唱で別声部が別テキストを同時に歌う楽譜（richte）では前段へ誤って寄りやすいので、
    //     **同一テキストが多数システムに反復している（＝模倣書法）ときだけ**補正する。
    const orderedNorms = seg.words.map((w) => normalize(w.source)).filter(Boolean);
    // 反復スパン: この文が強く出現するシステム数。模倣書法だと大きい（多声部が同テキストを反復）。
    let spanCount = 0;
    for (let s = sysCursor; s < ordered.length; s++) if (scores[s] >= best * 0.5) spanCount++;
    const onset0 = orderedNorms[0] ?? '';
    // 冒頭語は固有語（低 df）に限る: 冠詞・接続詞（"und"/"der"/"zu" 等）で前段へ寄るのを防ぐ。
    const distinctive = (df.get(onset0) ?? 1) <= ordered.length * 0.35;
    let chosen = sFull;
    if (spanCount >= 3 && onset0 && distinctive) {
      // 冒頭語が近似完全一致（≥0.9。弱い一致 "den"≈"denn"=0.8 は弾く）で現れる最も早い段へ。
      for (let s = sysCursor; s <= sFull; s++) {
        if (hasNearExact(s, onset0)) {
          chosen = s;
          break;
        }
      }
    }
    // アンカー語は冒頭語（あれば）を優先＝フレーズ開始位置に x を合わせる。
    const norm = hasWord(chosen, onset0)
      ? onset0
      : (norms.find((n) => hasWord(chosen, n)) ?? norms[0]);
    result[si] = { system: ordered[chosen], norm };
    sysCursor = chosen; // 単調前進（前段より前へは戻らない）
  });
  return result;
}

/**
 * 全節のセグメント→システム解決。並行有節（各節が同じ音楽に縦積み＝節間でシステム集合が重なる：
 * Im Walde・furusato）では、**セグメント index ごとに解決できた節の中央システムへ全節を揃える**
 * （parallel consensus）。これにより OCR の乏しい 2・3 番が誤って後方システムへドリフト／脱落するのを
 * 防ぐ（最もよく読める 1 番の解決に追随させる）。通作曲（各節が別セクション＝システム集合が重ならない：
 * lieder-5）では各節独立の解決のままにする。
 * @returns [verseGroupIndex][segIndex] の解決結果。
 */
function resolveVerseSystems(
  groups: { segments: Segment[] }[],
  lyricWords: LyricWord[],
  ordered: System[]
): (SegmentResolution | null)[][] {
  const per = groups.map((g) => resolveSegmentSystems(g.segments, lyricWords, ordered));
  if (groups.length < 2) return per;

  const sysIdx = new Map<System, number>();
  ordered.forEach((s, i) => sysIdx.set(s, i));
  const setOf = (res: (SegmentResolution | null)[]) =>
    new Set(res.filter((r): r is SegmentResolution => !!r).map((r) => sysIdx.get(r.system)!));

  // 並行判定: 節0 と各節のシステム集合の重なり率。過半が重なれば並行有節とみなす。
  const s0 = setOf(per[0]);
  let overlap = 0;
  let compared = 0;
  for (let v = 1; v < per.length; v++) {
    const sv = setOf(per[v]);
    for (const x of sv) if (s0.has(x)) overlap++;
    compared += sv.size;
  }
  if (compared === 0 || overlap / compared < 0.5) return per; // 通作曲 → 各節独立

  // parallel consensus: セグメント index ごとに、解決できた節の中で**最も早いシステム**へ全節を揃える
  // （中央値だと OCR の乏しい 2・3 番の後方ドリフトに引きずられ seg0 が後段へ飛ぶため、最も信頼できる
  // ＝最も早い＝1 番の正しい解決に合わせる）。セグメント順を保つため単調非減少に補正する。
  const maxSegs = Math.max(...groups.map((g) => g.segments.length));
  let prevSys = -1;
  for (let k = 0; k < maxSegs; k++) {
    const cand: number[] = [];
    for (let v = 0; v < per.length; v++) {
      const r = per[v][k];
      if (r) cand.push(sysIdx.get(r.system)!);
    }
    if (cand.length === 0) continue;
    const c = Math.max(Math.min(...cand), prevSys); // 最早＋単調非減少
    prevSys = c;
    const consensus = ordered[c];
    for (let v = 0; v < per.length; v++) {
      const seg = groups[v].segments[k];
      if (!seg) continue;
      const own = per[v][k];
      const norm = own?.norm || seg.words.map((w) => normalize(w.source)).find(Boolean) || '';
      per[v][k] = { system: consensus, norm };
    }
  }
  return per;
}

/**
 * システム内で正規化語 norm に一致する「最左の出現」（合唱の模倣書法で先に歌い出す声部＝
 * 多くはテナー等）を返す。x が最小、同点なら y が最小。
 */
/** 強一致とみなす類似度（この閾値以上の一致を最左候補として優先する）。 */
const STRONG_SIM = 0.8;

function leftmostInSystem(
  norm: string,
  sys: System,
  lyricWords: LyricWord[],
  threshold = SIM_THRESHOLD,
  minXPx = -Infinity
): LyricWord | null {
  const staffIdxSet = new Set(sys.staves.map((s) => s.index));
  // 2 段階: まず強一致（≥STRONG_SIM）の最左を採る。無ければ緩一致（≥threshold）の最左。
  // これにより、緩い編集距離で別語に誤一致（"Sache"→"Richte" ≈0.5）しても、実際の語（強一致）が
  // 存在すればそちらが選ばれ、前方の語の位置へ落ちない。
  let strong: LyricWord | null = null;
  let any: LyricWord | null = null;
  const better = (w: LyricWord, b: LyricWord | null) =>
    b === null || w.xStartPx < b.xStartPx || (w.xStartPx === b.xStartPx && w.yTopPx < b.yTopPx);
  for (const w of lyricWords) {
    if (w.pageIndex !== sys.pageIndex || !staffIdxSet.has(w.staffIndex)) continue;
    if (w.xStartPx < minXPx) continue;
    const sim = similarity(norm, w.normalized);
    if (sim < threshold) continue;
    if (better(w, any)) any = w;
    if (sim >= STRONG_SIM && better(w, strong)) strong = w;
  }
  return strong ?? any;
}

/** 1 節ぶんの解析入力（有節時は各節、非有節時は analysis.segments を単一の節として扱う）。 */
interface VerseGroup {
  verseIndex: number;
  segments: Segment[];
}

/**
 * 有節なら verses（各節）を、そうでなければ analysis.segments を単一グループ（verseIndex=0）として返す。
 * 有節判定は verses が 2 件以上あることをもって行う（1 件のみは実質単一節扱い）。
 */
function verseGroups(analysis: ScoreAnalysis): VerseGroup[] {
  if (analysis.verses && analysis.verses.length >= 2) {
    return analysis.verses.map((v, i) => ({ verseIndex: i, segments: v.segments }));
  }
  return [{ verseIndex: 0, segments: analysis.segments }];
}

/**
 * 逐語訳の対象となりうる語数（各セグメント内で正規化重複を除いた語の総数）。
 * matchGlosses はセグメント内重複を 1 回に畳むので、この数がカバレッジ分母になる。
 * 有節時は全節ぶんを合算する。
 */
export function totalGlossableWords(analysis: ScoreAnalysis): number {
  let total = 0;
  for (const vg of verseGroups(analysis)) {
    for (const seg of vg.segments) {
      const seen = new Set<string>();
      for (const w of seg.words) {
        const fn = normalize(w.source);
        if (fn) seen.add(fn);
      }
      total += seen.size;
    }
  }
  return total;
}

/** システムを読み順（ページ→上→下）に並べる。 */
function orderedSystems(systems: System[]): System[] {
  return [...systems].sort((a, b) => a.pageIndex - b.pageIndex || a.top.yTopPx - b.top.yTopPx);
}

/**
 * 逐語訳の配置。各語を厳密に対応歌詞の真下へ置くのはやめ、**文（セグメント）単位で 1 まとめ**にする。
 * 各セグメントの属するシステムを解決し（`resolveSegmentSystems`）、その文の全訳開始 x を起点として、
 * 逐語訳・IPA を読み順にそのシステム下部へ横並びに流す（実際の折り返し・段積みは render 側で行う）。
 *
 * 各語は歌詞と 1 対 1 照合しないため、OCR の読み取り成否に関わらず全語が必ず配置される（欠損ゼロ）。
 * セグメント内で正規化重複する語（"und" 等）は 1 回だけ注釈する。
 */
export function matchGlosses(
  analysis: ScoreAnalysis,
  lyricWords: LyricWord[],
  systems: System[]
): GlossPlacement[] {
  const ordered = orderedSystems(systems);
  const groups = verseGroups(analysis);
  // 照合は歌詞語全体を対象（節番号・行位置での分離はしない）。並行有節は parallel consensus で
  // 全節を同じシステムに揃え、通作曲は各節独立に解決する（resolveVerseSystems）。
  const segSysAll = resolveVerseSystems(groups, lyricWords, ordered);
  const placements: GlossPlacement[] = [];

  groups.forEach((vg, gi) => {
    const segSys = segSysAll[gi];

    vg.segments.forEach((seg, si) => {
      const res = segSys[si];
      if (!res) return;
      const sys = res.system;
      // 横並びの起点 x = 「始まりの語」の最左出現（無ければシステム左端）。
      const leftmost = leftmostInSystem(res.norm, sys, lyricWords);
      const startXPx = leftmost ? leftmost.xStartPx : sys.top.xLeftPx;

      let order = 0;
      const seen = new Set<string>();
      seg.words.forEach((w) => {
        const fn = normalize(w.source);
        if (!fn || seen.has(fn)) return; // セグメント内の重複語は 1 回だけ
        seen.add(fn);
        if (!w.ipa?.trim() && !w.gloss?.trim()) return; // 注釈が無い語は飛ばす
        placements.push({
          verseIndex: vg.verseIndex,
          segmentIndex: si,
          orderInSegment: order++,
          source: w.source,
          ipa: w.ipa,
          gloss: w.gloss,
          pageIndex: sys.pageIndex,
          staffIndex: sys.bottom.index,
          startXPx
        });
      });
    });
  });

  return placements;
}

/**
 * 全訳（文=セグメント）の配置。各セグメントの属するシステムに置く。
 * x（左端）はそのシステム内での「始まりの語」＝セグメント先頭語の最左出現（先に歌い出す声部）に合わせる。
 */
export function matchTranslations(
  analysis: ScoreAnalysis,
  lyricWords: LyricWord[],
  systems: System[]
): TranslationPlacement[] {
  const ordered = orderedSystems(systems);
  const groups = verseGroups(analysis);
  const segSysAll = resolveVerseSystems(groups, lyricWords, ordered);
  const placements: TranslationPlacement[] = [];

  groups.forEach((vg, gi) => {
    const segSys = segSysAll[gi];

    vg.segments.forEach((seg, si) => {
      const translation = seg.translation?.trim();
      if (!translation) return;
      const res = segSys[si];
      if (!res) return;
      // アンカーは見つかった語の最左出現。
      const leftmost = leftmostInSystem(res.norm, res.system, lyricWords);
      placements.push({
        verseIndex: vg.verseIndex,
        segmentIndex: si,
        translation,
        pageIndex: res.system.pageIndex,
        staffIndex: res.system.top.index,
        anchorXPx: leftmost ? leftmost.xStartPx : res.system.top.xLeftPx
      });
    });
  });

  return placements;
}
