/**
 * Anthropic (Claude) API 呼び出しの中核モジュール。
 *
 * SDK は採用せず、既存の外部 API 呼び出し（cloudflare-images.ts / ses.ts）に倣って
 * raw `fetch` で叩く。API キーは algolia.ts と同じく `$env/static/private` から直 import。
 *
 * 楽譜PDFはメモリに base64 全展開せず、R2 の ReadableStream を Anthropic Files API へ
 * ストリーム転送し、messages では file_id 参照で渡す（Cloudflare Workers のメモリ制約対策）。
 */
import { ANTHROPIC_API_KEY } from '$env/static/private';
import { targetLangEnglishName } from '$lib/score-lab/languages';
import type { ScoreAnalysis } from '$lib/score-lab/types';

const FILES_URL = 'https://api.anthropic.com/v1/files';
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const MODEL = 'claude-opus-4-8';
const MAX_TOKENS = 32000;
/** Files API と file 参照 messages の双方で必要な beta ヘッダ。 */
const FILES_BETA = 'files-api-2025-04-14';

const baseHeaders = {
  'x-api-key': ANTHROPIC_API_KEY,
  'anthropic-version': '2023-06-01'
};

/** 呼び出し側が HTTP ステータスに変換できるよう、原因コードを持つエラー。 */
export type ScoreLabErrorCode = 'too_long' | 'refusal' | 'upstream' | 'empty';

export class ScoreLabError extends Error {
  code: ScoreLabErrorCode;
  constructor(code: ScoreLabErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'ScoreLabError';
    this.code = code;
  }
}

/**
 * R2 の ReadableStream を Anthropic Files API に multipart でストリームアップロードする。
 * PDF 全体をメモリに展開せず、境界パート → ファイル本体 → 終端パートを流す。
 * @returns file_id
 */
export async function uploadPdfToAnthropic(
  body: ReadableStream<Uint8Array>,
  size: number,
  fileName = 'score.pdf'
): Promise<string> {
  const boundary = `----choral-lab-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const pre = encoder.encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
      `Content-Type: application/pdf\r\n\r\n`
  );
  const post = encoder.encode(`\r\n--${boundary}--\r\n`);
  const contentLength = pre.byteLength + size + post.byteLength;

  const multipart = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(pre);
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) controller.enqueue(value);
        }
      } finally {
        reader.releaseLock();
      }
      controller.enqueue(post);
      controller.close();
    }
  });

  const res = await fetch(FILES_URL, {
    method: 'POST',
    headers: {
      ...baseHeaders,
      'anthropic-beta': FILES_BETA,
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(contentLength)
    },
    body: multipart,
    // Cloudflare/undici はストリーム body に duplex 指定が必要
    duplex: 'half'
  } as RequestInit & { duplex: 'half' });

  if (!res.ok) {
    const errorText = await res.text();
    throw new ScoreLabError('upstream', `Anthropic Files API error: ${res.status} - ${errorText}`);
  }

  const data = (await res.json()) as { id?: string };
  if (!data.id) {
    throw new ScoreLabError('upstream', 'Anthropic Files API returned no file id');
  }
  return data.id;
}

/** アップロードした一時ファイルを Anthropic 側から削除する（best-effort）。 */
export async function deleteAnthropicFile(fileId: string): Promise<void> {
  await fetch(`${FILES_URL}/${fileId}`, {
    method: 'DELETE',
    headers: { ...baseHeaders, 'anthropic-beta': FILES_BETA }
  });
}

/** 1 セグメント（original / translation / words）のスキーマ。segments と verses[].segments で共有。 */
const SEGMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    original: { type: 'string' },
    translation: { type: 'string' },
    words: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          source: { type: 'string' },
          ipa: { type: 'string' },
          gloss: { type: 'string' }
        },
        required: ['source', 'ipa', 'gloss']
      }
    }
  },
  required: ['original', 'translation', 'words']
} as const;

/**
 * 構造化出力スキーマ。全 object に additionalProperties:false + required（minLength 等は非対応）。
 * 有節歌曲対応: isStrophic / verses（各節の並行 segments）を含む（ScoreAnalysis と一致）。
 */
const SCORE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    detectedSourceLanguage: { type: 'string' },
    detectedSourceLanguageBcp47: { type: 'string' },
    targetLanguage: { type: 'string' },
    title: { type: 'string' },
    fullText: { type: 'string' },
    fullTranslation: { type: 'string' },
    segments: {
      type: 'array',
      items: SEGMENT_SCHEMA
    },
    isStrophic: { type: 'boolean' },
    verses: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          number: { type: 'string' },
          segments: { type: 'array', items: SEGMENT_SCHEMA }
        },
        required: ['number', 'segments']
      }
    }
  },
  required: [
    'detectedSourceLanguage',
    'detectedSourceLanguageBcp47',
    'targetLanguage',
    'title',
    'fullText',
    'fullTranslation',
    'segments',
    'isStrophic',
    'verses'
  ]
} as const;

const SYSTEM_PROMPT =
  'You are a linguistic assistant specializing in choral music lyrics. ' +
  'You are given a musical score PDF. Extract the sung lyrics and produce a structured ' +
  'linguistic analysis (translation, word-by-word gloss, and IPA pronunciation). ' +
  'Return only data conforming to the provided JSON schema.';

function buildUserPrompt(targetEnglishName: string): string {
  return [
    'Analyze the lyrics in this choral score PDF.',
    '',
    `Target translation language: ${targetEnglishName}`,
    '',
    'Instructions:',
    '- Detect the source language of the lyrics. Set detectedSourceLanguage (English name, e.g. "Latin") and detectedSourceLanguageBcp47 (BCP47 code, e.g. "la").',
    '- fullText: extract ONLY the sung lyrics, in performance order. Exclude measure numbers, dynamics, tempo/expression markings, voice-part labels (Soprano/Alto/Tenor/Bass etc.), composer/lyricist names, copyright and page numbers. Separate lines with \\n. Collapse melismatic syllable splits back into normal words.',
    `- fullTranslation: a natural, fluent translation of the entire lyrics into ${targetEnglishName}.`,
    '- segments: split the lyrics into short segments (roughly one line or phrase each). The concatenation of all segments[].original (joined by \\n) must reproduce fullText.',
    '  - original: the source text of the segment.',
    `  - translation: a natural translation of that segment into ${targetEnglishName}.`,
    '  - words: a word-by-word breakdown. For languages written without spaces (Chinese, Japanese) or with heavy compounding/ligatures (German, Latin), split into consistent, meaningful units.',
    '    - source: the source word/unit EXACTLY IN THE SCRIPT/WRITING SYSTEM AS PRINTED IN THE SCORE.',
    '      This is critical: it is matched against the printed lyrics. If the score prints the lyrics',
    "      romanized (e.g. Japanese as 'U-sa-gi O-i-shi', Russian as Latin transliteration), then source",
    "      MUST be that romanization ('Usagi', 'Oishi') — do NOT convert it to kana/kanji/Cyrillic.",
    '      Conversely, if the score prints kana/kanji/Cyrillic, use that script. Match the page verbatim.',
    "    - ipa: IPA transcription of the SOURCE word's pronunciation as sung (NOT the translation). For Latin, follow ecclesiastical/choral Latin singing conventions.",
    `    - gloss: the word's meaning in ${targetEnglishName}.`,
    '- title: the piece title if present, otherwise an empty string.',
    '',
    'STROPHIC SONGS (multiple verses sung to the same music):',
    '- Detect whether this is a strophic song: the SAME melody carries several numbered verses,',
    '  printed as stacked lyric lines under each staff (e.g. lines beginning "1.", "2.", "3.").',
    '- Set isStrophic accordingly.',
    '- If isStrophic is true: populate verses[] with one entry per verse (number = "1", "2", ...).',
    '  Each verse has its own segments (original/translation/words), built the SAME way as above.',
    '  CRITICAL: split every verse into segments using the SAME phrase boundaries, so that',
    '  verses[i].segments[k] corresponds musically to verses[j].segments[k] (parallel segmentation).',
    '  Also fill the top-level segments/fullText/fullTranslation using verse 1 (for compatibility).',
    '- If isStrophic is false: set verses to an empty array [] and fill segments as usual.',
    `Set targetLanguage to "${targetEnglishName}".`
  ].join('\n');
}

export interface GenerateArgs {
  /** Anthropic Files API の file_id。 */
  fileId: string;
  /** 訳先言語の BCP47 コード（例 "ja"）。 */
  targetLanguage: string;
  signal?: AbortSignal;
}

/**
 * file_id で参照した楽譜PDFを Claude に解析させ、構造化 JSON を返す。
 * 出力が大きくなり得るため streaming で受け、SSE の text_delta を集約して JSON.parse する。
 */
export async function generateScoreAnalysis(args: GenerateArgs): Promise<ScoreAnalysis> {
  const targetEnglishName = targetLangEnglishName(args.targetLanguage);

  const requestBody = {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    stream: true,
    thinking: { type: 'adaptive' },
    output_config: {
      effort: 'high',
      format: { type: 'json_schema', schema: SCORE_SCHEMA }
    },
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'document', source: { type: 'file', file_id: args.fileId } },
          { type: 'text', text: buildUserPrompt(targetEnglishName) }
        ]
      }
    ]
  };

  const res = await fetch(MESSAGES_URL, {
    method: 'POST',
    headers: {
      ...baseHeaders,
      'anthropic-beta': FILES_BETA,
      'content-type': 'application/json'
    },
    body: JSON.stringify(requestBody),
    signal: args.signal
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new ScoreLabError(
      'upstream',
      `Anthropic Messages API error: ${res.status} - ${errorText}`
    );
  }
  if (!res.body) {
    throw new ScoreLabError('upstream', 'Anthropic Messages API returned no body');
  }

  const { jsonText, stopReason } = await collectStructuredJson(res.body);

  if (stopReason === 'max_tokens') throw new ScoreLabError('too_long');
  if (stopReason === 'refusal') throw new ScoreLabError('refusal');
  if (!jsonText.trim()) throw new ScoreLabError('empty');

  try {
    return JSON.parse(jsonText) as ScoreAnalysis;
  } catch {
    throw new ScoreLabError('empty', 'Failed to parse structured output JSON');
  }
}

/** SSE ストリームから text_delta を連結し、最終 JSON 文字列と stop_reason を返す。 */
async function collectStructuredJson(
  stream: ReadableStream<Uint8Array>
): Promise<{ jsonText: string; stopReason: string | null }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let jsonText = '';
  let stopReason: string | null = null;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;

        let ev: {
          type?: string;
          delta?: { type?: string; text?: string; stop_reason?: string };
          error?: unknown;
        };
        try {
          ev = JSON.parse(data);
        } catch {
          continue;
        }

        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          jsonText += ev.delta.text ?? '';
        } else if (ev.type === 'message_delta' && ev.delta?.stop_reason) {
          stopReason = ev.delta.stop_reason;
        } else if (ev.type === 'error') {
          throw new ScoreLabError(
            'upstream',
            `Anthropic stream error: ${JSON.stringify(ev.error)}`
          );
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return { jsonText, stopReason };
}
