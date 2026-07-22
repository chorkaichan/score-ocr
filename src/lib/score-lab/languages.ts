/**
 * 訳先言語の一覧と、BCP47 コード → 印刷用フォント設定（Google Fonts ファミリ・
 * CSS font-family スタック・書字方向）の決定論的マッピング。
 *
 * 印刷用 HTML は独立ドキュメントのため、アプリの @fontsource は使えない。
 * buildPrintHtml が原文言語（Claude が検出）と訳先言語の双方について
 * resolveFontConfig を呼び、必要な Google Fonts の <link> と font-family を差し込む。
 */

/** 訳先言語（ページのドロップダウン候補）。i18n 対応言語に揃える。 */
export interface TargetLanguage {
  /** BCP47 コード（値として API に渡す）。 */
  code: string;
  /** ドロップダウン表示名（各言語のネイティブ表記）。 */
  label: string;
  /** Claude のプロンプトに渡す言語の英語名。 */
  englishName: string;
}

export const TARGET_LANGUAGES: TargetLanguage[] = [
  { code: 'ja', label: '日本語', englishName: 'Japanese' },
  { code: 'en', label: 'English', englishName: 'English' },
  { code: 'de', label: 'Deutsch', englishName: 'German' },
  { code: 'fr', label: 'Français', englishName: 'French' },
  { code: 'es', label: 'Español', englishName: 'Spanish' },
  { code: 'it', label: 'Italiano', englishName: 'Italian' },
  { code: 'ko', label: '한국어', englishName: 'Korean' },
  { code: 'zh-CN', label: '简体中文', englishName: 'Simplified Chinese' },
  { code: 'zh-TW', label: '繁體中文', englishName: 'Traditional Chinese' },
  { code: 'ru', label: 'Русский', englishName: 'Russian' },
  { code: 'uk', label: 'Українська', englishName: 'Ukrainian' },
  { code: 'id', label: 'Bahasa Indonesia', englishName: 'Indonesian' },
  { code: 'ms', label: 'Bahasa Melayu', englishName: 'Malay' },
  { code: 'ar', label: 'العربية', englishName: 'Arabic' }
];

const TARGET_CODES = new Set(TARGET_LANGUAGES.map((l) => l.code));

/** 与えられたコードが訳先言語として妥当か。 */
export function isValidTargetLang(code: string): boolean {
  return TARGET_CODES.has(code);
}

/** コードから訳先言語の英語名を得る（Claude プロンプト用）。未知なら code をそのまま返す。 */
export function targetLangEnglishName(code: string): string {
  return TARGET_LANGUAGES.find((l) => l.code === code)?.englishName ?? code;
}

/** 印刷 HTML に差し込むフォント設定。 */
export interface FontConfig {
  /** ロードすべき Google Fonts のファミリ名（`family=` に入れる形式）。 */
  googleFamilies: string[];
  /** このスクリプトのテキストに適用する font-family スタック。 */
  cssStack: string;
  /** 書字方向。 */
  dir: 'ltr' | 'rtl';
}

/** IPA 記号を確実に表示するためのフォント（常時ロード）。 */
export const IPA_FONT_FAMILY = 'Charis SIL';
export const IPA_CSS_STACK = `"Charis SIL", "Gentium Plus", "Doulos SIL", "Noto Sans", serif`;

const LATIN_STACK = `"Noto Sans", "Noto Serif", system-ui, sans-serif`;

/**
 * BCP47 コードから印刷用フォント設定を決定論的に解決する。
 * 言語のサブタグ（先頭）とスクリプト／地域で CJK・アラビア語を判定する。
 */
export function resolveFontConfig(bcp47: string): FontConfig {
  const tag = (bcp47 || '').toLowerCase();
  const primary = tag.split('-')[0];

  // アラビア語（RTL）
  if (primary === 'ar' || tag.includes('arab')) {
    return {
      googleFamilies: ['Noto Sans Arabic', 'Noto Sans'],
      cssStack: `"Noto Sans Arabic", "Noto Naskh Arabic", "Noto Sans", sans-serif`,
      dir: 'rtl'
    };
  }

  // ヘブライ語（RTL）
  if (primary === 'he' || primary === 'iw' || tag.includes('hebr')) {
    return {
      googleFamilies: ['Noto Sans Hebrew', 'Noto Sans'],
      cssStack: `"Noto Sans Hebrew", "Noto Sans", sans-serif`,
      dir: 'rtl'
    };
  }

  // 日本語
  if (primary === 'ja') {
    return {
      googleFamilies: ['Noto Sans JP'],
      cssStack: `"Noto Sans JP", "Noto Sans", sans-serif`,
      dir: 'ltr'
    };
  }

  // 韓国語
  if (primary === 'ko') {
    return {
      googleFamilies: ['Noto Sans KR'],
      cssStack: `"Noto Sans KR", "Noto Sans", sans-serif`,
      dir: 'ltr'
    };
  }

  // 中国語（簡体／繁体）
  if (primary === 'zh') {
    const isTraditional =
      tag.includes('tw') || tag.includes('hk') || tag.includes('mo') || tag.includes('hant');
    const family = isTraditional ? 'Noto Sans TC' : 'Noto Sans SC';
    return {
      googleFamilies: [family],
      cssStack: `"${family}", "Noto Sans", sans-serif`,
      dir: 'ltr'
    };
  }

  // それ以外（ラテン・キリル・ギリシャ等は Noto Sans がカバー）
  return {
    googleFamilies: ['Noto Sans', 'Noto Serif'],
    cssStack: LATIN_STACK,
    dir: 'ltr'
  };
}
