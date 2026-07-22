/**
 * 五線（譜表）検出。tesseract は五線を読まないため CV（水平投影プロファイル法）で行う。
 *
 * 手順:
 *  1. sharp でグレースケール raw 画素化 → 固定しきい値で二値化。
 *  2. 各行の「暗画素数（rowDark）」を数える。五線はページ幅の大半に渡る near-full-width の
 *     水平特徴なので、rowDark がしきい値を超える行 = 五線候補行。
 *  3. 連続する候補行を「線バンド」に束ね、その中心 y を線位置とする。
 *  4. 線位置を「間隔がほぼ一定な 5 本」= 1 譜表としてグルーピング。
 *  5. 各譜表の xLeft/xRight を線行の暗画素の水平範囲から求める。
 *
 * 解像度非依存にするため、しきい値は幅に対する比率で持つ。
 *
 * ブラウザ移植版: sharp の `.grayscale().raw()` の代わりに、ラスタライズ段で計算済みの
 * `raster.gray`（1ch グレースケール画素）を直接使う（アルゴリズムは無改変）。
 */
import type { PageRaster, Staff } from './types';

/** 二値化しきい値の下限（Otsu がこれより低くてもここまでは暗を拾う。薄い五線対策）。 */
const INK_THRESHOLD_MIN = 170;
/** 二値化しきい値の上限（Otsu 併用時の暴走防止）。 */
const INK_THRESHOLD_MAX = 205;

/**
 * Otsu 法でグレースケール画像の二値化しきい値を求める。
 * 版によって五線が薄く（アンチエイリアスで灰色に）描かれることがあり、固定しきい値では
 * 一部の線を取りこぼす。Otsu で適応的に決めたうえで [MIN, MAX] にクランプする。
 */
function otsuThreshold(
  data: Uint8ClampedArray,
  width: number,
  channels: number,
  height: number
): number {
  const hist = new Array(256).fill(0);
  const total = width * height;
  for (let y = 0; y < height; y++) {
    const base = y * width * channels;
    for (let x = 0; x < width; x++) hist[data[base + x * channels]]++;
  }
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = INK_THRESHOLD_MIN;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      threshold = t;
    }
  }
  return Math.max(INK_THRESHOLD_MIN, Math.min(INK_THRESHOLD_MAX, threshold));
}

interface LineBand {
  /** 線の中心 y（px）。 */
  yCenter: number;
  /** 暗画素の最小 x / 最大 x（px）。 */
  xLeft: number;
  xRight: number;
}

/** ストリップ内で「線」とみなす暗画素比率（ストリップ幅に対する割合）。 */
const STRIP_LINE_RATIO = 0.55;
/** ストリップ 1 本の目標幅（px）。ページ幅をこれで割ってストリップ数を決める。 */
const STRIP_TARGET_WIDTH_PX = 450;

/**
 * 1 ページの譜表を検出する（区分＝ストリップ方式・傾斜/湾曲に頑健）。
 *
 * 傾斜・湾曲したスキャン譜では、五線が全幅で 1 行に揃わず「全幅投影で幅の 40% が暗い行」を
 * 満たさなくなり取りこぼす。そこでページを縦ストリップに分割し、各ストリップ（局所的にはほぼ
 * 直線）内で譜表を検出してから、中心 y のクラスタリングで統合する。これにより回転では取れない
 * 弓なりの歪みも吸収できる（座標系は変えない＝in-place 描画も従来どおり）。
 */
export async function detectStaves(raster: PageRaster): Promise<Staff[]> {
  const data = raster.gray;
  const width = raster.widthPx;
  const height = raster.heightPx;
  const channels = 1; // gray は 1ch
  const ink = otsuThreshold(data, width, channels, height);

  const K = Math.max(4, Math.min(16, Math.round(width / STRIP_TARGET_WIDTH_PX)));

  // 1 パスでストリップ別の行暗画素数を集計
  const rowDarkK: Int32Array[] = Array.from({ length: K }, () => new Int32Array(height));
  for (let y = 0; y < height; y++) {
    const base = y * width * channels;
    for (let x = 0; x < width; x++) {
      if (data[base + x * channels] < ink) {
        const k = Math.min(K - 1, Math.floor((x * K) / width));
        rowDarkK[k][y]++;
      }
    }
  }

  // 各ストリップで線バンド→譜表を検出
  const perStrip: Staff[][] = [];
  for (let k = 0; k < K; k++) {
    const x0 = Math.floor((k * width) / K);
    const x1 = Math.floor(((k + 1) * width) / K);
    const sw = x1 - x0;
    const thr = Math.max(3, Math.floor(sw * STRIP_LINE_RATIO));
    const bands: LineBand[] = [];
    let y = 0;
    while (y < height) {
      if (rowDarkK[k][y] < thr) {
        y++;
        continue;
      }
      const yStart = y;
      while (y < height && rowDarkK[k][y] >= thr) y++;
      const yCenter = Math.round((yStart + y - 1) / 2);
      const { xLeft, xRight } = horizontalExtent(data, width, channels, yCenter, ink, x0, x1);
      if (xRight - xLeft >= sw * 0.5) bands.push({ yCenter, xLeft, xRight });
    }
    perStrip.push(groupIntoStaves(bands, raster.pageIndex));
  }

  return mergeStripStaves(perStrip, K, raster.pageIndex);
}

/**
 * ストリップ別に検出した譜表を、中心 y のクラスタリングで統合する。
 * 同一譜表の各ストリップ中心は湾曲ぶんだけずれるが、隣接譜表とは譜表高さ以上離れるため、
 * 中心 y のギャップで塊に分ける。実在の譜表は多くのストリップで検出されるので、少数
 * ストリップにしか出ない塊（音符/連桁/歌詞の偶発的な塊）はノイズとして捨てる。
 */
function mergeStripStaves(perStrip: Staff[][], K: number, pageIndex: number): Staff[] {
  const all = perStrip.flat();
  if (all.length === 0) return [];
  const cy = (s: Staff) => (s.yTopPx + s.yBottomPx) / 2;
  const heights = all.map((s) => s.yBottomPx - s.yTopPx).sort((a, b) => a - b);
  const medH = heights[Math.floor(heights.length / 2)] || 1;
  const tol = medH * 0.6; // クラスタ許容（隣接譜表と混ざらない範囲で湾曲を吸収）

  const sorted = [...all].sort((a, b) => cy(a) - cy(b));
  const clusters: Staff[][] = [];
  let run: Staff[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    if (cy(sorted[i]) - cy(sorted[i - 1]) <= tol) run.push(sorted[i]);
    else {
      clusters.push(run);
      run = [sorted[i]];
    }
  }
  clusters.push(run);

  const minSupport = Math.max(2, Math.ceil(K * 0.35));
  const staves: Staff[] = [];
  for (const c of clusters) {
    if (c.length < minSupport) continue;
    staves.push({
      pageIndex,
      index: 0,
      xLeftPx: Math.min(...c.map((s) => s.xLeftPx)),
      xRightPx: Math.max(...c.map((s) => s.xRightPx)),
      yTopPx: median(c.map((s) => s.yTopPx)),
      yBottomPx: median(c.map((s) => s.yBottomPx)),
      lineSpacingPx: median(c.map((s) => s.lineSpacingPx))
    });
  }
  staves.sort((a, b) => a.yTopPx - b.yTopPx);
  staves.forEach((s, i) => (s.index = i));
  return staves;
}

/**
 * 指定行 y の [x0, x1) 範囲での暗画素の水平範囲（最初と最後の暗ピクセルの x）を返す。
 * ノート/ステムで線が途切れても左端・右端の暗ピクセルは残るので min/max x で足りる。
 */
function horizontalExtent(
  data: Uint8ClampedArray,
  width: number,
  channels: number,
  y: number,
  ink: number,
  x0 = 0,
  x1 = width
): { xLeft: number; xRight: number } {
  const base = y * width * channels;
  let xLeft = -1;
  let xRight = -1;
  for (let x = x0; x < x1; x++) {
    if (data[base + x * channels] < ink) {
      if (xLeft < 0) xLeft = x;
      xRight = x;
    }
  }
  if (xLeft < 0) return { xLeft: x0, xRight: x0 };
  return { xLeft, xRight };
}

/**
 * 線バンド列を譜表にグルーピングする。線間隔（intra, 小）で密集する塊を 1 譜表とみなす。
 * 薄い線の取りこぼしや ledger line 混入に耐えるため、「厳密 5 本」ではなく
 * **ギャップで塊に分割し、4〜6 本を 1 譜表**として扱う（7 本以上は 5 本ずつに分割）。
 */
function groupIntoStaves(bands: LineBand[], pageIndex: number): Staff[] {
  if (bands.length < 4) return [];

  const gaps: number[] = [];
  for (let i = 1; i < bands.length; i++) gaps.push(bands[i].yCenter - bands[i - 1].yCenter);

  // 譜表内の典型間隔 = 全ギャップの中央値（線は 5 本ずつ密集するので中央値は intra-staff 側に寄る）
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const medianGap = sortedGaps[Math.floor(sortedGaps.length / 2)];
  // 同一譜表内とみなす上限（中央値の 1.8 倍）。これを超えたら別譜表の境界。
  const intraMax = medianGap * 1.8;

  // まずギャップで塊（cluster）に分割
  const clusters: LineBand[][] = [];
  let run: LineBand[] = [bands[0]];
  for (let i = 1; i < bands.length; i++) {
    if (bands[i].yCenter - bands[i - 1].yCenter <= intraMax) run.push(bands[i]);
    else {
      clusters.push(run);
      run = [bands[i]];
    }
  }
  clusters.push(run);

  // 各塊を譜表に変換（4〜6本=1譜表、7本以上=5本ずつ分割、3本以下=ノイズ破棄）
  const staves: Staff[] = [];
  for (const c of clusters) {
    if (c.length >= 4 && c.length <= 6) {
      staves.push(buildStaff(c, pageIndex, staves.length));
    } else if (c.length >= 7) {
      for (let i = 0; i + 5 <= c.length; i += 5) {
        staves.push(buildStaff(c.slice(i, i + 5), pageIndex, staves.length));
      }
    }
  }

  // ページ内の上→下順に index を振り直す
  staves.sort((a, b) => a.yTopPx - b.yTopPx);
  staves.forEach((s, i) => (s.index = i));
  return staves;
}

function buildStaff(lines: LineBand[], pageIndex: number, index: number): Staff {
  const yTopPx = lines[0].yCenter;
  const yBottomPx = lines[lines.length - 1].yCenter;
  const xLeftPx = median(lines.map((b) => b.xLeft));
  const xRightPx = median(lines.map((b) => b.xRight));
  return {
    pageIndex,
    index,
    xLeftPx,
    xRightPx,
    yTopPx,
    yBottomPx,
    lineSpacingPx: (yBottomPx - yTopPx) / Math.max(1, lines.length - 1)
  };
}

function median(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** 1 システム（段）= 縦に近接した譜表群（合唱譜では SATB の 4 段など）。 */
export interface System {
  pageIndex: number;
  /** 含まれる譜表（上→下）。 */
  staves: Staff[];
  /** 最上段（合唱譜のソプラノ）。 */
  top: Staff;
  /** 最下段（合唱譜のバス）。 */
  bottom: Staff;
}

/**
 * 1 ページの譜表をシステム（段）にグルーピングする（構造的手がかりを使う頑健版）。
 *
 * 段間ギャップが狭い楽譜では「ギャップの大小」だけでは段内/段間を分離できない。そこで、
 * **隣接譜表が左端の縦線（brace／システムの左バーライン）で連結されているか**で判定する:
 * 2 譜表の間の空白帯について、左端領域 [0, 幅の 20%] に「空白帯の上端付近と下端付近の**両方**に
 * インクがあり、帯の過半を占める」列が 1 本でもあれば連結（=同一システム）。段間は左端が白なので非連結。
 * 「両端」を要求することで、途中に検出漏れの譜表があってもその brace の張り出しに惑わされない。
 *
 * @param raster 対象ページのラスタ。
 * @param staves 全ページの譜表（このページぶんだけ使う）。
 */
export async function detectSystems(raster: PageRaster, staves: Staff[]): Promise<System[]> {
  const onPage = staves
    .filter((s) => s.pageIndex === raster.pageIndex)
    .sort((a, b) => a.yTopPx - b.yTopPx);
  if (onPage.length === 0) return [];

  const data = raster.gray;
  const width = raster.widthPx;
  const channels = 1;
  const ink = otsuThreshold(data, width, channels, raster.heightPx);
  const xHi = Math.floor(width * 0.2);

  const connected = (a: Staff, b: Staff): boolean => {
    const gTop = a.yBottomPx + 2;
    const gBot = b.yTopPx - 2;
    const h = gBot - gTop;
    if (h <= 0) return true; // 重なり/極小ギャップは連結扱い
    // 左端領域に「ギャップをほぼ連続して貫く縦線」（＝brace/bracket または左バーライン）が 1 本でも
    // あれば連結。**最長連続ラン**が高さの 80% 以上を要求する（総インク量ではなく連続性）。
    // これにより、段間で隣接する 2 つの括弧の端（上段の下端セリフ＋下段の上端セリフ）が「両端に
    // インクあり」で誤連結する問題を防ぐ（別々の括弧＝ラン途切れ、連続する括弧＝長いラン）。
    const need = h * 0.8;
    for (let x = 0; x < xHi; x++) {
      let run = 0;
      for (let y = gTop; y < gBot; y++) {
        if (data[y * width * channels + x * channels] < ink) {
          run++;
          if (run >= need) return true;
        } else {
          run = 0;
        }
      }
    }
    return false;
  };

  // 隣接譜表を「連結条件」でグルーピングするヘルパ。
  const groupBy = (sameFn: (a: Staff, b: Staff) => boolean): Staff[][] => {
    const groups: Staff[][] = [];
    let g: Staff[] = [onPage[0]];
    for (let i = 1; i < onPage.length; i++) {
      if (sameFn(onPage[i - 1], onPage[i])) g.push(onPage[i]);
      else {
        groups.push(g);
        g = [onPage[i]];
      }
    }
    groups.push(g);
    return groups;
  };

  // (1) brace 連結のみの分割（狭い楽譜・lieder・通常譜で有効。段を貫く連続縦線で判定）。
  const braceGroups = groupBy(connected);

  // (2) 大ギャップ強制分割つき（brace が段間を誤連結する lieder-5 等の救済）。段内/段間ギャップの
  //     代表値（中央値）より明確に大きいギャップは brace を上書きして分割する。
  const gaps: number[] = [];
  for (let i = 1; i < onPage.length; i++) gaps.push(onPage[i].yTopPx - onPage[i - 1].yBottomPx);
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const intra = sortedGaps.length ? sortedGaps[Math.floor(sortedGaps.length / 2)] : 0;
  const LARGE = intra * 1.6;
  const gapGroups = groupBy((prev, cur) => {
    const gap = cur.yTopPx - prev.yBottomPx;
    if (intra > 0 && gap > LARGE) return false;
    return connected(prev, cur);
  });

  // 大ギャップ分割は「結果が規則的」なときだけ採用する。合唱譜のシステムは同数の段（SATB=4 等）が
  // 並ぶので、支配的な段サイズが全体の 7 割以上を占めれば規則的とみなす。歌詞が段内に入り段間より
  // 段内ギャップが大きい併記譜（furusato: [1,2,2,2,3]）では不規則になるため brace 分割へフォールバック
  // し、ページ全体を 1 システムとして注釈がブロック外（上/下）に出るようにする（段内への誤描画防止）。
  const modalCoverage = (groups: Staff[][]): number => {
    if (groups.length === 0) return 0;
    const counts = new Map<number, number>();
    for (const g of groups) counts.set(g.length, (counts.get(g.length) ?? 0) + g.length);
    let best = 0;
    for (const c of counts.values()) best = Math.max(best, c);
    return best / onPage.length;
  };
  const chosen =
    gapGroups.length > braceGroups.length && modalCoverage(gapGroups) >= 0.7
      ? gapGroups
      : braceGroups;

  return chosen.map((g) => ({
    pageIndex: raster.pageIndex,
    staves: g,
    top: g[0],
    bottom: g[g.length - 1]
  }));
}

/**
 * 譜表をシステム（段）にグルーピングする（幾何のみの簡易版・後方互換）。
 * 段間が狭い楽譜では分離できないため、通常は detectSystems（構造的手がかり）を使う。
 */
export function groupSystems(staves: Staff[]): System[] {
  const byPage = new Map<number, Staff[]>();
  for (const s of staves) {
    if (!byPage.has(s.pageIndex)) byPage.set(s.pageIndex, []);
    byPage.get(s.pageIndex)!.push(s);
  }

  const systems: System[] = [];
  for (const [pageIndex, list] of byPage) {
    const sorted = [...list].sort((a, b) => a.yTopPx - b.yTopPx);
    if (sorted.length === 0) continue;

    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i].yTopPx - sorted[i - 1].yBottomPx);
    const boundary = systemGapThreshold(gaps);

    let group: Staff[] = [sorted[0]];
    const flush = () => {
      systems.push({
        pageIndex,
        staves: group,
        top: group[0],
        bottom: group[group.length - 1]
      });
      group = [];
    };
    for (let i = 1; i < sorted.length; i++) {
      const gap = sorted[i].yTopPx - sorted[i - 1].yBottomPx;
      if (gap > boundary) flush();
      group.push(sorted[i]);
    }
    if (group.length) flush();
  }
  return systems;
}

/**
 * 譜表間ギャップ列を「段内(小)／段間(大)」の 2 クラスに最適分割し、その境界値を返す。
 * 狭い楽譜では段内と段間のギャップが近く固定倍率では分離できないため、1 次元 k-means 相当
 * （within-class 二乗誤差最小の分割点）で適応的に決める。ギャップがほぼ一様なら分割せず
 * Infinity（=そのページは 1 システム）を返す。
 */
function systemGapThreshold(gaps: number[]): number {
  if (gaps.length < 2) return Infinity;
  const s = [...gaps].sort((a, b) => a - b);
  // 段内ギャップの代表値 = 下位半分の中央値（段間の外れ値・欠落譜表による巨大ギャップに強い）。
  // 合唱譜は 1 システムあたり 3 段内 + 1 段間なので、下位側は段内が優勢。
  const lower = s.slice(0, Math.max(1, Math.floor(s.length / 2)));
  const intra = lower[Math.floor((lower.length - 1) / 2)];
  const upper = s.slice(Math.floor(s.length / 2));
  const inter = upper[Math.floor((upper.length - 1) / 2)];
  // 段間クラスが段内より十分大きくなければ「一様」= 分割しない（1 システム）。
  if (inter < intra * 1.3) return Infinity;
  // 段内の 1.4 倍を境界に（段内の上振れは含め、段間は超える狙い）。
  return intra * 1.4;
}
