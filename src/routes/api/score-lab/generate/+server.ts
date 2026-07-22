import { json } from '@sveltejs/kit';
import { AwsClient } from 'aws4fetch';
import * as v from 'valibot';

import {
  CLOUDFLARE_ACCOUNT_ID,
  R2_ACCESS_KEY_ID,
  R2_BUCKET_NAME,
  R2_SECRET_ACCESS_KEY,
  TURNSTILE_SECRET_KEY
} from '$env/static/private';
import { isValidTargetLang } from '$lib/score-lab/languages';
import {
  deleteAnthropicFile,
  generateScoreAnalysis,
  ScoreLabError,
  uploadPdfToAnthropic
} from '$lib/server/claude';
import { verifyTurnstileToken } from '$lib/server/turnstile';
import { scoreLabGenerateSchema } from '$lib/validation/schema';

import type { RequestHandler } from './$types';

const BUCKET_NAME = R2_BUCKET_NAME;
const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15MB
const TMP_PREFIX = 'score-lab/tmp/';

/**
 * R2 の一時 PDF を Anthropic Files API へストリーム転送し、Claude で解析して構造化 JSON を返す。
 * 成功・失敗いずれでも R2 一時オブジェクトと Anthropic 側の一時ファイルを削除する。
 * ログイン不要（隠しプレビュー機能）。
 *
 * R2 の読み書きは presigned URL（aws4fetch）で行い、常にリモート実バケットを対象とする。
 * presigned PUT（upload-url）が dev/prod とも実 R2 に書くため、バインディング（dev ではローカル
 * エミュレーションを読む）ではなく presigned に統一することで両環境で整合する。
 */
export const POST: RequestHandler = async ({ request }) => {
  // === 将来の有料プランゲート挿入点 ===
  // const session = await locals.auth();
  // if (!session?.user) return json({ error: 'unauthorized' }, { status: 401 });
  // if (userPlan !== 'pro') return json({ error: 'payment_required' }, { status: 402 });

  let body: v.InferOutput<typeof scoreLabGenerateSchema>;
  try {
    body = v.parse(scoreLabGenerateSchema, await request.json());
  } catch {
    return json({ error: 'Invalid request body' }, { status: 400 });
  }

  const turnstileValid = await verifyTurnstileToken(body.turnstileToken, TURNSTILE_SECRET_KEY);
  if (!turnstileValid) {
    return json({ error: 'turnstile' }, { status: 403 });
  }

  if (!isValidTargetLang(body.targetLang)) {
    return json({ error: 'invalid_language' }, { status: 400 });
  }

  // パストラバーサル防止: 一時プレフィックス配下のキーのみ許可
  if (!body.r2Key.startsWith(TMP_PREFIX) || body.r2Key.includes('..')) {
    return json({ error: 'invalid_key' }, { status: 403 });
  }

  const r2 = new AwsClient({
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto'
  });
  const objectUrl = `https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com/${BUCKET_NAME}/${body.r2Key}`;

  // R2 からストリーム取得（presigned GET）
  const getReq = await r2.sign(new Request(`${objectUrl}?X-Amz-Expires=600`, { method: 'GET' }), {
    aws: { signQuery: true }
  });
  const getRes = await fetch(getReq);
  if (!getRes.ok || !getRes.body) {
    return json({ error: 'not_found' }, { status: 404 });
  }

  const contentLength = Number(getRes.headers.get('content-length') ?? '0');
  if (contentLength > MAX_FILE_SIZE) {
    await deleteR2Object(r2, objectUrl);
    return json({ error: 'file_too_large' }, { status: 413 });
  }

  let pdfBody: ReadableStream<Uint8Array>;
  let pdfSize: number;
  if (contentLength > 0) {
    pdfBody = getRes.body;
    pdfSize = contentLength;
  } else {
    // Content-Length が無い稀なケースのみ一度だけバッファリング
    const buf = await getRes.arrayBuffer();
    if (buf.byteLength > MAX_FILE_SIZE) {
      await deleteR2Object(r2, objectUrl);
      return json({ error: 'file_too_large' }, { status: 413 });
    }
    pdfBody = new Response(buf).body as ReadableStream<Uint8Array>;
    pdfSize = buf.byteLength;
  }

  let fileId: string | null = null;
  try {
    fileId = await uploadPdfToAnthropic(pdfBody, pdfSize);
    const analysis = await generateScoreAnalysis({ fileId, targetLanguage: body.targetLang });
    return json(analysis);
  } catch (err) {
    if (err instanceof ScoreLabError) {
      if (err.code === 'too_long') return json({ error: 'too_long' }, { status: 422 });
      if (err.code === 'refusal') return json({ error: 'refusal' }, { status: 422 });
      if (err.code === 'empty') return json({ error: 'empty' }, { status: 502 });
    }
    console.error('score-lab generate failed:', err);
    return json({ error: 'generation_failed' }, { status: 502 });
  } finally {
    // 一時リソースの後始末（成功・失敗いずれも）
    await deleteR2Object(r2, objectUrl).catch(() => {});
    if (fileId) await deleteAnthropicFile(fileId).catch(() => {});
  }
};

/** presigned DELETE で R2 の一時オブジェクトを削除する。 */
async function deleteR2Object(r2: AwsClient, objectUrl: string): Promise<void> {
  const delReq = await r2.sign(
    new Request(`${objectUrl}?X-Amz-Expires=600`, { method: 'DELETE' }),
    {
      aws: { signQuery: true }
    }
  );
  await fetch(delReq);
}
