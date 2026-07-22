/**
 * ブラウザ I/O 層: 埋め込みフォントの解決と取得。
 *
 * Node/Bun 版（render.ts の readFileSync）の代替。訳先言語（BCP47）に応じて必要な glyf TTF を
 * static からフェッチし、`FontBytes`（訳文用・IPA 用）を返す。
 *
 * 重要（設計 §6.2）: pdf-lib のサブセット埋め込みは **glyf outline の TTF が必須**。CFF/OpenType
 * （OTTO, 例: Noto Sans JP）はサブセット時に字形が欠落する。埋め込むのは「選択された 1 訳先言語 + IPA」
 * だけでよい（原文歌詞は元 PDF 上にあり描かない）。
 *  - IPA + ラテン系9言語 + キリル(ru/uk) は **Charis SIL**（glyf, OFL, ~750KB）1 本をサブセット埋め込み。
 *  - 日本語(ja) は **Zen Maru Gothic**（glyf, OFL）を**全埋め込み(subset:false)**。pdf-lib のサブセットは
 *    CJK で字形を落とす（実測: Noto CFF も Zen glyf も欠落）ため、CJK は全埋め込みが必須。
 *  - 韓国語(ko)・中国語(zh)・アラビア(ar) の glyf フォントは未投入（別途対応）。フォールバック警告を出す。
 */
import type { FontBytes } from '../core/render';

/** self-host フォントの配置先。 */
const FONT_BASE = '/score-lab/fonts/';

/** IPA・ラテン系・キリルを網羅する glyf フォント（OFL・サブセット可）。 */
const CHARIS_SIL = `${FONT_BASE}CharisSIL-Regular.ttf`;
/** 日本語訳文フォント（glyf・OFL）。サブセットで字形が落ちるため全埋め込みで使う。 */
const ZEN_MARU_JP = `${FONT_BASE}ZenMaruGothic-Regular.ttf`;

interface TargetFont {
  url: string;
  /** サブセット埋め込み可か（CJK は false=全埋め込み）。 */
  subset: boolean;
}

/**
 * 訳先言語（BCP47・小文字化した primary）→ 訳文フォント。
 * ラテン/キリル/IPA は Charis SIL（サブセット）。ja は Zen Maru Gothic（全埋め込み）。
 * ko/zh/ar は未投入（フォールバック警告）。
 */
const TARGET_FONT_BY_LANG: Record<string, TargetFont> = {
  // ラテン系（サブセット可）
  en: { url: CHARIS_SIL, subset: true },
  de: { url: CHARIS_SIL, subset: true },
  fr: { url: CHARIS_SIL, subset: true },
  es: { url: CHARIS_SIL, subset: true },
  it: { url: CHARIS_SIL, subset: true },
  id: { url: CHARIS_SIL, subset: true },
  ms: { url: CHARIS_SIL, subset: true },
  // キリル（サブセット可）
  ru: { url: CHARIS_SIL, subset: true },
  uk: { url: CHARIS_SIL, subset: true },
  // 日本語（CJK: 全埋め込み）
  ja: { url: ZEN_MARU_JP, subset: false }
  // ko, zh-CN, zh-TW, ar は未投入 → resolveTargetFont でフォールバック警告。
};

/** 訳先言語 → 訳文フォント。未対応は Charis SIL フォールバック（字形欠落しうる）。 */
function resolveTargetFont(targetLang: string): TargetFont {
  const primary = (targetLang || '').toLowerCase();
  const font = TARGET_FONT_BY_LANG[primary] ?? TARGET_FONT_BY_LANG[primary.split('-')[0]];
  if (font) return font;
  console.warn(
    `[score-lab overlay] 訳先言語 "${targetLang}" の埋め込みフォント未投入（ko/zh/ar 等）。` +
      `Charis SIL で代替するため字形が欠落する可能性があります。`
  );
  return { url: CHARIS_SIL, subset: true };
}

const cache = new Map<string, Promise<Uint8Array>>();

/** URL からフォントバイト列を取得（同一 URL は 1 回だけフェッチしてキャッシュ）。 */
function fetchFont(url: string): Promise<Uint8Array> {
  let p = cache.get(url);
  if (!p) {
    p = fetch(url).then(async (res) => {
      if (!res.ok) throw new Error(`フォント取得に失敗しました: ${url} (${res.status})`);
      return new Uint8Array(await res.arrayBuffer());
    });
    cache.set(url, p);
  }
  return p;
}

/** 訳先言語に応じた埋め込みフォント一式（訳文用・IPA 用）を取得する。 */
export async function loadFontBytes(targetLang: string): Promise<FontBytes> {
  const target = resolveTargetFont(targetLang);
  const [targetFontBytes, ipaFontBytes] = await Promise.all([
    fetchFont(target.url),
    fetchFont(CHARIS_SIL)
  ]);
  return { targetFontBytes, ipaFontBytes, subsetTarget: target.subset };
}
