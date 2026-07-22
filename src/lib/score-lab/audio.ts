/**
 * 原文歌詞の音声読み上げ（AWS Polly）に使う、BCP47 コード → Polly ボイス設定の
 * 決定論的マッピング。クライアント（対応言語かの判定）とサーバー（合成）で共有する。
 *
 * 対応するのは Polly にボイスが存在する言語のみ。合唱で頻出のラテン語（la）や
 * 教会スラヴ語（cu）などは Polly に該当ボイスが無いため非対応（音声 UI を出さない）。
 * ボイスは languages.ts の resolveFontConfig と同様に、BCP47 の先頭サブタグで解決する。
 */

/** Polly の合成に渡すボイス設定。 */
export interface VoiceConfig {
  /** Polly VoiceId。 */
  voiceId: string;
  /** 合成エンジン。ボイスが neural 非対応の言語は 'standard'。 */
  engine: 'neural' | 'standard';
}

/**
 * BCP47 の先頭サブタグ → Polly ボイス。
 * neural は自然さ優先で採用。neural ボイスが無い言語は確実に存在する standard ボイスを使う。
 * 新しい言語を足す場合はここに追加する（VoiceId / engine の誤りは合成時エラーになるため注意）。
 */
const VOICES: Record<string, VoiceConfig> = {
  // neural（自然な音声）
  en: { voiceId: 'Joanna', engine: 'neural' },
  de: { voiceId: 'Vicki', engine: 'neural' },
  it: { voiceId: 'Bianca', engine: 'neural' },
  fr: { voiceId: 'Lea', engine: 'neural' },
  es: { voiceId: 'Lucia', engine: 'neural' },
  pt: { voiceId: 'Ines', engine: 'neural' },
  nl: { voiceId: 'Laura', engine: 'neural' },
  ja: { voiceId: 'Kazuha', engine: 'neural' },
  ko: { voiceId: 'Seoyeon', engine: 'neural' },
  zh: { voiceId: 'Zhiyu', engine: 'neural' }, // 簡体・繁体とも Mandarin ボイスで読み上げ
  ar: { voiceId: 'Hala', engine: 'neural' },
  // standard（neural ボイス非提供の言語）
  ru: { voiceId: 'Tatyana', engine: 'standard' },
  pl: { voiceId: 'Ewa', engine: 'standard' },
  sv: { voiceId: 'Astrid', engine: 'standard' },
  nb: { voiceId: 'Liv', engine: 'standard' },
  da: { voiceId: 'Naja', engine: 'standard' },
  tr: { voiceId: 'Filiz', engine: 'standard' }
};

/** BCP47 コードから Polly ボイスを解決する。非対応言語なら null。 */
export function resolveVoice(bcp47: string): VoiceConfig | null {
  const primary = (bcp47 || '').toLowerCase().split('-')[0];
  return VOICES[primary] ?? null;
}

/** 与えられた原文言語コードが音声読み上げに対応しているか。 */
export function isAudioSupported(bcp47: string): boolean {
  return resolveVoice(bcp47) !== null;
}
