import { json } from '@sveltejs/kit';
import * as v from 'valibot';

import { AWS_ACCESS_KEY_ID, AWS_REGION, AWS_SECRET_ACCESS_KEY } from '$env/static/private';
import { isAudioSupported } from '$lib/score-lab/audio';
import { PollyError, synthesizeSpeech } from '$lib/server/score-lab/polly';
import { scoreLabTtsSchema } from '$lib/validation/schema';

import type { RequestHandler } from './$types';

/**
 * 原文歌詞テキストを AWS Polly で mp3 に合成して返す（音声プレビュー / mp3 ダウンロード共用）。
 * ログイン不要（隠しプレビュー機能）。コスト濫用は text の maxLength（schema 側 10000 文字）で抑制する。
 * 高コストな Claude 解析（generate）側で Turnstile を消費済みのため、ここでは再検証しない
 * （Turnstile トークンは 1 回しか消費できず、done ステートでは有効なトークンが無い）。
 */
export const POST: RequestHandler = async ({ request }) => {
  // === 将来の有料プランゲート挿入点 ===
  // const session = await locals.auth();
  // if (!session?.user) return json({ error: 'unauthorized' }, { status: 401 });
  // if (userPlan !== 'pro') return json({ error: 'payment_required' }, { status: 402 });

  let body: v.InferOutput<typeof scoreLabTtsSchema>;
  try {
    body = v.parse(scoreLabTtsSchema, await request.json());
  } catch {
    return json({ error: 'Invalid request body' }, { status: 400 });
  }

  if (!isAudioSupported(body.langCode)) {
    return json({ error: 'unsupported_language' }, { status: 400 });
  }

  try {
    const mp3 = await synthesizeSpeech({
      text: body.text,
      langCode: body.langCode,
      env: { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION }
    });

    return new Response(mp3, {
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-store'
      }
    });
  } catch (err) {
    if (err instanceof PollyError && err.code === 'unsupported_language') {
      return json({ error: 'unsupported_language' }, { status: 400 });
    }
    console.error('score-lab tts failed:', err);
    return json({ error: 'tts_failed' }, { status: 502 });
  }
};
