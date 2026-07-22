import { TURNSTILE_SITE_KEY } from '$env/static/private';
import { TARGET_LANGUAGES } from '$lib/score-lab/languages';

import type { PageServerLoad } from './$types';

/**
 * 楽譜PDF 逐語訳・IPA プレビュー（隠しページ・直リンク限定・ログイン不要）。
 * ナビ／サイトマップには載せない。認証チェックも行わない。
 */
export const load: PageServerLoad = async () => {
  return {
    turnstileSiteKey: TURNSTILE_SITE_KEY,
    languages: TARGET_LANGUAGES
  };
};
