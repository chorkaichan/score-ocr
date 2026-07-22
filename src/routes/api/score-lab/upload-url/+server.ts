import { json } from '@sveltejs/kit';
import { AwsClient } from 'aws4fetch';
import { customAlphabet } from 'nanoid';
import * as v from 'valibot';

import {
  CLOUDFLARE_ACCOUNT_ID,
  R2_ACCESS_KEY_ID,
  R2_BUCKET_NAME,
  R2_SECRET_ACCESS_KEY
} from '$env/static/private';
import { scoreLabUploadUrlSchema } from '$lib/validation/schema';

import type { RequestHandler } from './$types';

const nanoid = customAlphabet('1234567890abcdef', 12);

const BUCKET_NAME = R2_BUCKET_NAME;
const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15MB（Claude の 32MB 上限より十分下）

/**
 * 楽譜PDF 逐語訳・IPA プレビュー機能のアップロード用 presigned PUT URL を発行する。
 * DB には保存せず、一時プレフィックス score-lab/tmp/ 配下に置く（generate 後に削除）。
 * ログイン不要（隠しプレビュー機能）。
 *
 * Turnstile 検証はコスト源である generate 側でのみ行う（Turnstile トークンは 1 回しか
 * 消費できないため、upload-url と generate の二重検証はできない）。upload-url は署名発行のみ・
 * 発行先を一時プレフィックスに限定し、R2 のライフサイクルルールでの自動失効を前提とする。
 */
export const POST: RequestHandler = async ({ request }) => {
  let body: v.InferOutput<typeof scoreLabUploadUrlSchema>;
  try {
    body = v.parse(scoreLabUploadUrlSchema, await request.json());
  } catch {
    return json({ error: 'Invalid request body' }, { status: 400 });
  }

  if (body.fileSize > MAX_FILE_SIZE) {
    return json({ error: 'file_too_large', maxFileSize: MAX_FILE_SIZE }, { status: 413 });
  }

  const r2Key = `score-lab/tmp/${nanoid()}.pdf`;

  const r2 = new AwsClient({
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto'
  });

  const r2Url = `https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com/${BUCKET_NAME}/${r2Key}?X-Amz-Expires=3600`;
  const signed = await r2.sign(new Request(r2Url, { method: 'PUT' }), { aws: { signQuery: true } });

  return json({ r2Key, uploadUrl: signed.url, maxFileSize: MAX_FILE_SIZE });
};
