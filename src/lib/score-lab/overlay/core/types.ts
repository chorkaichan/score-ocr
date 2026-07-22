/**
 * overlay パイプライン内部で使う型定義（ブラウザ移植版）。
 * 座標は特記なき限り「ページ画像のピクセル（左上原点・y は下方向）」。
 * PDF ポイント（左下原点）への変換は render 段で行う。
 *
 * Node/Bun 版（scripts/score-lab-overlay/types.ts）との差分:
 *  - PageRaster が `png: Buffer` を持たず、代わりに `gray`（1ch グレースケール画素・CV 用）と
 *    `source`（元 RGBA 画素・OCR/ストリップ切り出し用）を持つ。sharp/@napi-rs/canvas の代替。
 */

/** 元ページ 1 枚のラスタライズ結果（グレースケール画素＋元 RGBA 画素）。 */
export interface PageRaster {
  /** 0 始まりのページ番号。 */
  pageIndex: number;
  /** PDF のページ幅（ポイント, 1/72 inch）。 */
  widthPt: number;
  /** PDF のページ高さ（ポイント）。 */
  heightPt: number;
  /** ラスタ画像の幅（px）。 */
  widthPx: number;
  /** ラスタ画像の高さ（px）。 */
  heightPx: number;
  /** ラスタライズ DPI。 */
  dpi: number;
  /**
   * グレースケール画素（Rec.709 輝度・1 チャンネル・長さ = widthPx*heightPx）。
   * sharp の `.grayscale().raw()` 相当。譜表検出・行インク走査に使う。
   */
  gray: Uint8ClampedArray;
  /**
   * 元ページの RGBA 画素（ImageData.data 相当・長さ = widthPx*heightPx*4）。
   * OCR 入力とリフローのストリップ切り出しに使う（tesseract/pdf 埋め込み PNG の生成元）。
   */
  source: Uint8ClampedArray;
}

/** 検出した 1 譜表（五線 1 段）の幾何情報（px）。 */
export interface Staff {
  pageIndex: number;
  /** ページ内の上→下の並び順（0 始まり）。 */
  index: number;
  xLeftPx: number;
  xRightPx: number;
  /** 最上線の y。 */
  yTopPx: number;
  /** 最下線の y。 */
  yBottomPx: number;
  /** 隣接線の平均間隔（px）。 */
  lineSpacingPx: number;
}

/** OCR が返した 1 トークン（≒音節/単語）の bbox（px）。 */
export interface OcrToken {
  pageIndex: number;
  text: string;
  xLeftPx: number;
  yTopPx: number;
  xRightPx: number;
  yBottomPx: number;
  xCenterPx: number;
  yCenterPx: number;
  /** OCR 信頼度 0–100。 */
  conf: number;
  /** 割り当てた譜表（ページ内 index）。未割当は null。 */
  staffIndex: number | null;
}

/** Claude の 1 語に OCR 位置を対応付けた結果。 */
export interface PlacedWord {
  /** Claude 語の通し番号（segments を平坦化した順）。 */
  wordIndex: number;
  /** 所属セグメント番号。 */
  segmentIndex: number;
  source: string;
  ipa: string;
  gloss: string;
  pageIndex: number;
  staffIndex: number;
  /** 対応 OCR トークンの中心 x（px）。 */
  xCenterPx: number;
  /** 対応 OCR トークンの上端 y（px, 参考）。 */
  tokenTopPx: number;
}

/** レイアウト後の 1 注釈（描画用・px 座標）。 */
export interface Annotation {
  kind: 'translation' | 'gloss';
  pageIndex: number;
  /** 所属システムのキー（`page:topStaffIndex`）。リフロー時にストリップと一緒に移動させる。 */
  systemId: string;
  /** テキスト（gloss は IPA + 訳語を行で持つ）。 */
  lines: string[];
  /** 各行のフォント種別（translation: 訳先言語 / gloss: ipa|target）。 */
  lineFonts: ('target' | 'ipa')[];
  /** 有節歌曲の節番号（0=1番）。非有節は 0/未設定。縦積みの第1キーに使う。 */
  verseIndex?: number;
  /** 所属セグメント番号（gloss のみ）。同一文の逐語訳を横並びにまとめるのに使う。 */
  segmentIndex?: number;
  /** セグメント内の読み順（gloss のみ。横並びの左→右順）。 */
  orderInSegment?: number;
  /** アンカー x（px）。translation は左端、gloss は所属文の全訳開始 x（横並びの起点）。 */
  anchorXPx: number;
  /** アンカー y（px, 上端基準）。translation は譜表上端−マージン、gloss は譜表下端+マージン。 */
  anchorYPx: number;
  /** true: アンカー x を中央揃え（gloss）、false: 左揃え（translation）。 */
  centerX: boolean;
  /** true: アンカー y より上に伸ばす（translation）、false: 下に伸ばす（gloss）。 */
  growUp: boolean;
}
