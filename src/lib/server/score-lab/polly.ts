/**
 * AWS Polly で原文歌詞テキストを mp3 に合成する。
 * SES と同じ aws4fetch（AwsClient）+ AWS 認証情報を service: 'polly' で流用する。
 *
 * Polly の SynthesizeSpeech は 1 リクエスト最大 3000 課金文字のため、行境界を優先して
 * チャンク分割し、各チャンクの mp3（生 MPEG フレーム列）を単純連結する。
 *
 * 発音学習用途のため、SSML の <prosody rate> でゆっくり読み上げる。
 * rate はパーセント指定（100% が既定速度）。Polly の実効下限は 20%（それ未満はクランプ）だが、
 * 明瞭さとのバランスから SPEECH_RATE = 50%（既定の半分の速さ）。
 */
import { AwsClient } from 'aws4fetch';

import { resolveVoice } from '$lib/score-lab/audio';

/** Polly の 3000 課金文字上限に対する安全マージン付きのチャンクサイズ。 */
const MAX_CHARS_PER_REQUEST = 2800;

/** 読み上げ速度（SSML prosody rate）。既定 100% に対しできるだけ遅く。 */
const SPEECH_RATE = '50%';

/** SSML に埋め込むため XML 特殊文字をエスケープ（Claude 出力は信頼しない）。 */
function escapeXml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export type PollyErrorCode = 'unsupported_language' | 'upstream';

export class PollyError extends Error {
  code: PollyErrorCode;
  constructor(code: PollyErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'PollyError';
    this.code = code;
  }
}

export interface SynthesizeArgs {
  /** 読み上げる原文テキスト（歌詞全文）。 */
  text: string;
  /** 原文言語の BCP47 コード（ボイス解決に使う）。 */
  langCode: string;
  env: {
    AWS_ACCESS_KEY_ID: string;
    AWS_SECRET_ACCESS_KEY: string;
    AWS_REGION: string;
  };
}

/**
 * 行境界を優先して text を最大 maxLen 文字のチャンクに分割する。
 * 1 行が maxLen を超える場合のみ、その行を maxLen 単位でハード分割する。
 */
function chunkText(text: string, maxLen: number): string[] {
  const chunks: string[] = [];
  let current = '';

  const pushCurrent = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = '';
    }
  };

  for (const line of text.split('\n')) {
    if (line.length > maxLen) {
      // 長すぎる 1 行は単独でハード分割
      pushCurrent();
      for (let i = 0; i < line.length; i += maxLen) {
        chunks.push(line.slice(i, i + maxLen));
      }
      continue;
    }
    // +1 は改行分
    if (current.length + line.length + 1 > maxLen) {
      pushCurrent();
    }
    current = current.length === 0 ? line : `${current}\n${line}`;
  }
  pushCurrent();

  return chunks;
}

/**
 * 原文テキストを Polly で mp3 に合成して返す。
 * 非対応言語なら PollyError('unsupported_language')、Polly 側エラーなら PollyError('upstream')。
 */
export async function synthesizeSpeech(args: SynthesizeArgs): Promise<ArrayBuffer> {
  const voice = resolveVoice(args.langCode);
  if (!voice) {
    throw new PollyError('unsupported_language');
  }

  const polly = new AwsClient({
    accessKeyId: args.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: args.env.AWS_SECRET_ACCESS_KEY,
    region: args.env.AWS_REGION,
    service: 'polly'
  });
  const url = `https://polly.${args.env.AWS_REGION}.amazonaws.com/v1/speech`;

  const chunks = chunkText(args.text, MAX_CHARS_PER_REQUEST);
  const parts: Uint8Array[] = [];

  for (const chunk of chunks) {
    const ssml = `<speak><prosody rate="${SPEECH_RATE}">${escapeXml(chunk)}</prosody></speak>`;
    const res = await polly.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        OutputFormat: 'mp3',
        Text: ssml,
        TextType: 'ssml',
        VoiceId: voice.voiceId,
        Engine: voice.engine
      })
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new PollyError('upstream', `Polly ${res.status}: ${detail}`);
    }
    parts.push(new Uint8Array(await res.arrayBuffer()));
  }

  // 各チャンクの mp3（生 MPEG フレーム列）を連結
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new ArrayBuffer(total);
  const merged = new Uint8Array(out);
  let offset = 0;
  for (const p of parts) {
    merged.set(p, offset);
    offset += p.length;
  }
  return out;
}
