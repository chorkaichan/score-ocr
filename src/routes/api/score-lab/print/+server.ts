import { json } from '@sveltejs/kit';
import * as v from 'valibot';

import { buildPrintHtml } from '$lib/server/score-lab/print-html';
import { scoreLabPrintSchema } from '$lib/validation/schema';

import type { RequestHandler } from './$types';

/**
 * 構造化 JSON から印刷用 HTML を生成して返す（決定論的・Claude 呼び出しなし）。
 * プレビュー（iframe srcdoc）と印刷で同一の HTML を使う。認証・Turnstile 不要。
 */
export const POST: RequestHandler = async ({ request }) => {
  let body: v.InferOutput<typeof scoreLabPrintSchema>;
  try {
    body = v.parse(scoreLabPrintSchema, await request.json());
  } catch {
    return json({ error: 'Invalid request body' }, { status: 400 });
  }

  const html = buildPrintHtml(body.analysis, { targetLangCode: body.targetLang });

  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store'
    }
  });
};
