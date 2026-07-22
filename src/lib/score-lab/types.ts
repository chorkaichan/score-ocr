/**
 * 楽譜PDF 逐語訳・IPA プレビュー機能の構造化出力型。
 * Claude の構造化出力（output_config.format）と 1:1 で対応する。
 * サーバー／クライアント双方で共有する（値を含まない型のみ）。
 */

/** 逐語訳の 1 単語（原語・IPA・訳語）。 */
export interface WordEntry {
  /** 原語の 1 単語（分かち書きしない言語では意味単位）。 */
  source: string;
  /** source の IPA 発音記号（原語の発音。訳語ではない）。 */
  ipa: string;
  /** source の逐語訳（訳先言語での語義）。 */
  gloss: string;
}

/** 歌詞の 1 セグメント（おおむね 1 行〜1 フレーズ）。 */
export interface Segment {
  /** 原文（このセグメントの歌詞）。 */
  original: string;
  /** このセグメント全体の自然な訳文。 */
  translation: string;
  /** 逐語訳の単語列。 */
  words: WordEntry[];
}

/**
 * 有節歌曲（strophic）の 1 節（1番・2番…）。同じ旋律に歌われる各節を表す。
 * segments は他の節と**同じフレーズ境界で並行**に並べる（配置整合のため）。
 */
export interface Verse {
  /** 節番号の表示（例 "1", "2", "3"）。 */
  number: string;
  /** この節のセグメント（逐語訳・訳付き）。 */
  segments: Segment[];
}

/** Claude が 1 回の呼び出しで返す楽譜歌詞の解析結果。 */
export interface ScoreAnalysis {
  /** 検出した原文言語の英語名（例: "Latin", "German"）。 */
  detectedSourceLanguage: string;
  /** 検出した原文言語の BCP47 コード（例: "la", "de"）。フォント／dir 解決に使う。 */
  detectedSourceLanguageBcp47: string;
  /** 訳先言語の英語名（リクエストで指定した言語）。 */
  targetLanguage: string;
  /** 曲のタイトル（不明なら空文字）。 */
  title: string;
  /** 抽出した歌詞全文（行区切りは \n）。 */
  fullText: string;
  /** 歌詞全文の自然な訳文。 */
  fullTranslation: string;
  /** セグメント単位の逐語訳。 */
  segments: Segment[];
  /**
   * 有節歌曲（同じ旋律に複数の節を歌う）か。true のとき verses に各節の解析を入れる。
   */
  isStrophic: boolean;
  /**
   * 各節（1番・2番…）の解析。isStrophic=false のときは空配列。
   * 有節時は各節の segments を並行（同一フレーズ境界）で並べる。
   * このとき最上位の segments には（通常）1番の内容を入れる（後方互換の単一節フォールバック用）。
   */
  verses: Verse[];
}
