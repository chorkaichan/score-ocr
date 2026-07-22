/**
 * 照合結果（gloss / translation の配置）を、譜表・システム幾何と合わせて描画用 Annotation
 * （px 座標）に変換する。
 *
 * 仕様（ユーザー指定・改訂2）:
 *  - 全訳（文）: その文が属する「システム（段）の最上段＝ソプラノの上」。x = システム内での
 *    「始まりの語」の左端（match 側で算出）、y = ソプラノ上端 − マージン（ト音記号を避けるため十分高く）。
 *  - 逐語訳・IPA: 各語を対応歌詞の真下へ厳密配置するのはやめ、**文単位で 1 まとまり**にする。
 *    その文の全訳開始 x を起点に、逐語訳・IPA を読み順でシステム下部へ横並びに流す（折り返し・
 *    段積みは render 側）。y = （バス譜表下端 or バス声部の歌詞下端の低い方）+ マージン。
 */
import type { GlossPlacement, LyricWord, TranslationPlacement } from './match';
import type { System } from './staves';
import type { Annotation, Staff } from './types';

export interface LayoutOptions {
  /** 全訳をソプラノ上端から離す量（lineSpacing 倍）。ト音記号回避のため大きめ。 */
  translationMargin: number;
  /** 逐語訳をバス（＋歌詞）下端から離す量（lineSpacing 倍）。 */
  glossMargin: number;
}

const DEFAULTS: LayoutOptions = { translationMargin: 3.0, glossMargin: 0.8 };

export function buildAnnotations(
  staves: Staff[],
  systems: System[],
  lyricWords: LyricWord[],
  glosses: GlossPlacement[],
  translations: TranslationPlacement[],
  opts: Partial<LayoutOptions> = {}
): Annotation[] {
  const o = { ...DEFAULTS, ...opts };

  // 有節歌曲か（節番号が 2 つ以上）。真なら注釈に "N. " ラベルを付ける。
  const maxVerse = Math.max(
    0,
    ...translations.map((t) => t.verseIndex),
    ...glosses.map((g) => g.verseIndex)
  );
  const strophic = maxVerse > 0;
  const verseLabel = (v: number) => `${v + 1}. `;

  // 譜表 index → システム
  const systemByStaff = new Map<string, System>();
  for (const sys of systems) {
    for (const st of sys.staves) systemByStaff.set(`${st.pageIndex}:${st.index}`, sys);
  }

  // システムごとの「実効下端」= バス譜表下端と、バス声部の歌詞下端の低い方
  const systemBottomY = new Map<System, number>();
  for (const sys of systems) {
    let bottom = sys.bottom.yBottomPx;
    for (const w of lyricWords) {
      if (w.pageIndex === sys.pageIndex && w.staffIndex === sys.bottom.index) {
        bottom = Math.max(bottom, w.yBottomPx);
      }
    }
    systemBottomY.set(sys, bottom);
  }

  const anns: Annotation[] = [];

  // 全訳（システム最上段=ソプラノの上、x=始まりの語）。有節時は先頭に "N. " ラベルを付ける。
  for (const t of translations) {
    const sys = systemByStaff.get(`${t.pageIndex}:${t.staffIndex}`);
    if (!sys) continue;
    const text = strophic ? verseLabel(t.verseIndex) + t.translation : t.translation;
    anns.push({
      kind: 'translation',
      pageIndex: t.pageIndex,
      systemId: `${sys.pageIndex}:${sys.top.index}`,
      lines: [text],
      lineFonts: ['target'],
      verseIndex: t.verseIndex,
      segmentIndex: t.segmentIndex,
      anchorXPx: t.anchorXPx,
      anchorYPx: sys.top.yTopPx - o.translationMargin * sys.top.lineSpacingPx,
      centerX: false,
      growUp: true
    });
  }

  // 逐語訳・IPA（システム最下段=バス＋歌詞の下）
  // 有節時: 各節ブロックの先頭セルに "N. " ラベルを付け、どの節の逐語訳かを示す。
  // glosses は matchGlosses が節→セグメント→読み順で push するので、各節で最初に現れる語が
  // その節ブロックの先頭になる（systemId ごとに独立にラベルする）。
  const labeledVerseBands = new Set<string>();
  for (const g of glosses) {
    const sys = systemByStaff.get(`${g.pageIndex}:${g.staffIndex}`);
    if (!sys) continue;
    const bandKey = `${sys.pageIndex}:${sys.top.index}:${g.verseIndex}`;
    const needLabel = strophic && !labeledVerseBands.has(bandKey);
    let ipa = g.ipa?.trim() ? `[${g.ipa.trim()}]` : '';
    let gloss = g.gloss?.trim() ?? '';
    if (needLabel) {
      // ラベルは訳語（target）行に付す。訳語が無ければ IPA 行に付す。
      if (gloss) gloss = verseLabel(g.verseIndex) + gloss;
      else if (ipa) ipa = verseLabel(g.verseIndex) + ipa;
      labeledVerseBands.add(bandKey);
    }
    const lines: string[] = [];
    const fonts: ('target' | 'ipa')[] = [];
    if (ipa) {
      lines.push(ipa);
      fonts.push('ipa');
    }
    if (gloss) {
      lines.push(gloss);
      fonts.push('target');
    }
    if (lines.length === 0) continue;
    const bottomY = systemBottomY.get(sys) ?? sys.bottom.yBottomPx;
    anns.push({
      kind: 'gloss',
      pageIndex: g.pageIndex,
      systemId: `${sys.pageIndex}:${sys.top.index}`,
      lines,
      lineFonts: fonts,
      verseIndex: g.verseIndex,
      segmentIndex: g.segmentIndex,
      orderInSegment: g.orderInSegment,
      // x は所属文の全訳開始位置（横並びの起点）。実際の x 座標・折り返しは render 側で決定する。
      anchorXPx: g.startXPx,
      anchorYPx: bottomY + o.glossMargin * sys.bottom.lineSpacingPx,
      centerX: false,
      growUp: false
    });
  }

  return anns;
}
