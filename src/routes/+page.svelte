<script lang="ts">
  import { LoaderCircle } from '@lucide/svelte';
  import { Turnstile } from 'svelte-turnstile';

  import { dev } from '$app/environment';
  import { Button } from '$lib/components/ui/button';
  import * as Select from '$lib/components/ui/select';
  import { isAudioSupported } from '$lib/score-lab/audio';
  import type { ScoreAnalysis } from '$lib/score-lab/types';

  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15MB

  let file = $state<File | null>(null);
  let targetLang = $state('ja');
  let turnstileToken = $state(dev ? 'dev-skip' : '');
  let status = $state<'idle' | 'uploading' | 'generating' | 'rendering' | 'done' | 'error'>('idle');
  let previewHtml = $state('');
  let errorMsg = $state('');

  // 出力形式: sheet=対訳シート（別レイアウトHTML・従来）、overlay=元PDFへ注釈を重ね書き
  let outputFormat = $state<'sheet' | 'overlay'>('sheet');
  // overlay のサブ選択: 段間が狭い楽譜向けのリフロー再構成（既定 on）
  let reflow = $state(true);
  // overlay 生成物（注釈付き PDF）の blob URL と進捗表示
  let overlayUrl = $state('');
  let overlayProgress = $state('');
  let iframeEl = $state<HTMLIFrameElement | null>(null);
  let fileInputEl = $state<HTMLInputElement | null>(null);
  let turnstileRef: Turnstile | undefined = $state();

  // 原文の音声読み上げ（Polly）
  let analysis = $state<ScoreAnalysis | null>(null);
  let audioStatus = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
  let audioUrl = $state('');
  let audioError = $state('');

  const audioSupported = $derived(
    !!analysis && isAudioSupported(analysis.detectedSourceLanguageBcp47)
  );
  const audioFileName = $derived(
    `${(analysis?.title || 'score').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'score'}.mp3`
  );

  const selectedLangLabel = $derived(
    data.languages.find((l) => l.code === targetLang)?.label ?? ''
  );
  const busy = $derived(
    status === 'uploading' || status === 'generating' || status === 'rendering'
  );
  const canGenerate = $derived(!!file && !!turnstileToken && !busy);

  const overlayFileName = $derived(
    `${(analysis?.title || 'score').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'score'}.annotated.pdf`
  );

  // overlay パイプラインの進捗ステージを日本語ラベルに変換する。
  function overlayStageLabel(stage: string, done: number, total: number): string {
    switch (stage) {
      case 'rasterize':
        return total > 1 ? `楽譜を画像化中… ${done}/${total}` : '楽譜を画像化中…';
      case 'detect-ocr':
        return `譜表検出・歌詞認識中… ${done}/${total}`;
      case 'match':
        return '訳・発音の配置を計算中…';
      case 'render':
        return 'PDF を生成中…';
      default:
        return '処理中…';
    }
  }

  function onFileChange(event: Event) {
    const input = event.target as HTMLInputElement;
    const f = input.files?.[0] ?? null;
    errorMsg = '';
    if (f && f.type !== 'application/pdf') {
      errorMsg = 'PDF ファイルを選択してください。';
      file = null;
      return;
    }
    if (f && f.size > MAX_FILE_SIZE) {
      errorMsg = 'ファイルサイズは 15MB までです。';
      file = null;
      return;
    }
    file = f;
  }

  function handleTurnstile(event: CustomEvent<{ token: string }>) {
    turnstileToken = event.detail.token;
  }

  function handleTurnstileError() {
    errorMsg = '認証に失敗しました。ページを再読み込みしてください。';
  }

  function mapError(code: string): string {
    switch (code) {
      case 'too_long':
        return '楽譜が長すぎて解析できませんでした。ページ数を減らしてお試しください。';
      case 'refusal':
        return 'この楽譜は解析できませんでした。';
      case 'turnstile':
        return '認証に失敗しました。ページを再読み込みしてください。';
      case 'file_too_large':
        return 'ファイルサイズは 15MB までです。';
      case 'not_found':
        return 'アップロードに失敗しました。もう一度お試しください。';
      default:
        return 'エラーが発生しました。もう一度お試しください。';
    }
  }

  async function generate() {
    if (!file || !turnstileToken) return;
    errorMsg = '';
    previewHtml = '';
    if (overlayUrl) {
      URL.revokeObjectURL(overlayUrl);
      overlayUrl = '';
    }
    overlayProgress = '';

    try {
      // 1. presigned PUT URL を取得
      status = 'uploading';
      const urlRes = await fetch('/api/score-lab/upload-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: file.name, fileSize: file.size })
      });
      if (!urlRes.ok) {
        const e = (await urlRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(e.error ?? 'upload_url_failed');
      }
      const { r2Key, uploadUrl } = (await urlRes.json()) as { r2Key: string; uploadUrl: string };

      // 2. R2 へ直接 PUT（Worker を経由しない）
      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf' },
        body: file
      });
      if (!putRes.ok) throw new Error('upload_failed');

      // 3. Claude で解析（Turnstile はここで検証）
      status = 'generating';
      const genRes = await fetch('/api/score-lab/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ r2Key, targetLang, turnstileToken })
      });
      if (!genRes.ok) {
        const e = (await genRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(e.error ?? 'generation_failed');
      }
      const result = (await genRes.json()) as ScoreAnalysis;
      analysis = result;

      if (outputFormat === 'overlay') {
        // 4-B. 元 PDF に全訳・逐語訳・IPA を重ね書き（ブラウザ内で生成・永続化なし）。
        // 元 PDF のバイト列はクライアントの file から直接取得する（R2 側が消えても影響しない）。
        status = 'rendering';
        const { buildOverlayPdf } = await import('$lib/score-lab/overlay/pipeline');
        const pdfBytes = new Uint8Array(await file.arrayBuffer());
        const outPdf = await buildOverlayPdf(pdfBytes, result, {
          targetLang,
          reflow,
          onProgress: (stage, done, total) => {
            overlayProgress = overlayStageLabel(stage, done, total);
          }
        });
        // Uint8Array<ArrayBufferLike> を Blob に渡すため新規 Uint8Array で包む（型・lint 両対応）
        const blob = new Blob([new Uint8Array(outPdf)], { type: 'application/pdf' });
        overlayUrl = URL.createObjectURL(blob);
      } else {
        // 4-A. 対訳シート HTML を生成（決定論的・サーバー側純関数）。
        const printRes = await fetch('/api/score-lab/print', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ analysis: result, targetLang })
        });
        if (!printRes.ok) throw new Error('print_failed');
        previewHtml = await printRes.text();
      }

      status = 'done';
    } catch (err) {
      status = 'error';
      errorMsg = mapError(err instanceof Error ? err.message : '');
    }
  }

  function printPreview() {
    iframeEl?.contentWindow?.focus();
    iframeEl?.contentWindow?.print();
  }

  // 原文歌詞を Polly で mp3 合成し、プレビュー再生 / ダウンロードに使う blob URL を作る
  async function synthesizeAudio() {
    if (!analysis || !audioSupported || audioStatus === 'loading') return;
    audioError = '';
    audioStatus = 'loading';
    // 直前の blob URL を解放
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
      audioUrl = '';
    }
    try {
      const res = await fetch('/api/score-lab/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: analysis.fullText,
          langCode: analysis.detectedSourceLanguageBcp47
        })
      });
      if (!res.ok) {
        const e = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(e.error ?? 'tts_failed');
      }
      const blob = await res.blob();
      audioUrl = URL.createObjectURL(blob);
      audioStatus = 'ready';
    } catch {
      audioStatus = 'error';
      audioError = '音声の生成に失敗しました。もう一度お試しください。';
    }
  }

  // 別のファイルを生成するためのリセット（入力・プレビュー・Turnstileトークンをクリア）
  function reset() {
    status = 'idle';
    file = null;
    previewHtml = '';
    errorMsg = '';
    if (overlayUrl) URL.revokeObjectURL(overlayUrl);
    overlayUrl = '';
    overlayProgress = '';
    if (fileInputEl) fileInputEl.value = '';
    turnstileToken = dev ? 'dev-skip' : '';
    turnstileRef?.reset();
    // 音声状態のクリア（blob URL を解放）
    analysis = null;
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioUrl = '';
    audioStatus = 'idle';
    audioError = '';
  }
</script>

<svelte:head>
  <title>楽譜 対訳・発音プレビュー</title>
  <meta name="robots" content="noindex,nofollow" />
</svelte:head>

<main class="mt-6 flex justify-center md:mt-10">
  <div class="mx-4 w-full max-w-3xl">
    <h1 class="mb-2 text-2xl font-bold">楽譜 対訳・発音プレビュー</h1>
    <p class="text-muted-foreground mb-8 text-sm">
      楽譜PDFから歌詞を抽出し、全文訳・逐語訳・IPA発音記号を生成します。出力形式は「対訳シート」（別レイアウトのシートをブラウザ印刷でPDF化）と「元楽譜に重ね書き」（元PDFの余白に注釈を直接書き込んだPDF）から選べます。
      <span class="font-medium">（プレビュー機能）</span>
    </p>

    <div class="flex flex-col space-y-6">
      {#if status !== 'done'}
        <!-- PDF アップロード -->
        <div class="flex flex-col space-y-1.5">
          <span class="block text-sm font-medium">楽譜PDF（最大 15MB）</span>
          <div class="flex items-center gap-3">
            <label
              for="pdf"
              class="bg-muted hover:bg-muted/80 inline-flex shrink-0 cursor-pointer items-center rounded px-3 py-1.5 text-sm font-medium transition-colors"
            >
              ファイルを選択
            </label>
            <span class="text-muted-foreground min-w-0 flex-1 truncate text-sm">
              {file ? file.name : '選択されていません'}
            </span>
          </div>
          <input
            id="pdf"
            type="file"
            accept="application/pdf"
            onchange={onFileChange}
            bind:this={fileInputEl}
            aria-label="楽譜PDFを選択"
            class="sr-only"
          />
        </div>

        <!-- 訳先言語 -->
        <div class="flex flex-col space-y-1.5">
          <label for="lang" class="block text-sm font-medium">訳先言語</label>
          <Select.Root
            type="single"
            value={targetLang}
            onValueChange={(value) => {
              if (value) targetLang = value;
            }}
          >
            <Select.Trigger id="lang" class="w-full max-w-xs">
              <span>{selectedLangLabel}</span>
            </Select.Trigger>
            <Select.Content>
              {#each data.languages as lang (lang.code)}
                <Select.Item value={lang.code} label={lang.label} />
              {/each}
            </Select.Content>
          </Select.Root>
        </div>

        <!-- 出力形式 -->
        <div class="flex flex-col space-y-1.5">
          <span class="block text-sm font-medium">出力形式</span>
          <div class="flex flex-col gap-2">
            <label class="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="outputFormat"
                value="sheet"
                bind:group={outputFormat}
                class="mt-1"
              />
              <span>
                <span class="font-medium">対訳シート</span>
                <span class="text-muted-foreground block text-xs">
                  訳・逐語訳・発音を別レイアウトに組んだシート（ブラウザ印刷でPDF化）
                </span>
              </span>
            </label>
            <label class="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="outputFormat"
                value="overlay"
                bind:group={outputFormat}
                class="mt-1"
              />
              <span>
                <span class="font-medium">元楽譜に重ね書き</span>
                <span class="text-muted-foreground block text-xs">
                  元の楽譜PDFの余白に訳・逐語訳・発音を直接書き込んだPDF（ブラウザ内で生成）
                </span>
              </span>
            </label>
          </div>
          {#if outputFormat === 'overlay'}
            <label class="mt-1 ml-6 flex items-center gap-2 text-sm">
              <input type="checkbox" bind:checked={reflow} />
              <span>
                段組みを再構成して余白を確保
                <span class="text-muted-foreground text-xs">（段間が狭い楽譜で推奨）</span>
              </span>
            </label>
          {/if}
        </div>

        <!-- Turnstile -->
        {#if !dev}
          <div>
            <Turnstile
              bind:this={turnstileRef}
              siteKey={data.turnstileSiteKey}
              on:callback={handleTurnstile}
              on:error={handleTurnstileError}
            />
          </div>
        {/if}

        {#if errorMsg}
          <p class="text-sm text-red-600">{errorMsg}</p>
        {/if}

        <!-- 生成ボタン（ラベルは固定。進捗はボタン外に表示して残像を防ぐ） -->
        <div class="flex items-center gap-3">
          <Button onclick={generate} disabled={!canGenerate}>生成する</Button>
          {#if busy}
            <span class="text-muted-foreground inline-flex items-center gap-2 text-sm">
              <LoaderCircle class="animate-spin" size={16} aria-hidden="true" />
              {#if status === 'uploading'}
                アップロード中…
              {:else if status === 'generating'}
                解析中…（30秒ほどかかります）
              {:else}
                {overlayProgress || '注釈PDFを生成中…'}（ブラウザ内で処理・数十秒〜数分）
              {/if}
            </span>
          {/if}
        </div>
      {:else}
        <!-- 生成完了後のアクション -->
        <div class="flex flex-wrap items-center gap-3">
          {#if overlayUrl}
            <a
              href={overlayUrl}
              download={overlayFileName}
              class="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex items-center rounded px-4 py-2 text-sm font-medium transition-colors"
            >
              注釈付き PDF をダウンロード
            </a>
          {:else}
            <Button onclick={printPreview}>PDF として印刷 / 保存</Button>
          {/if}
          <Button variant="outline" onclick={reset}>別のファイルを生成</Button>
        </div>

        <!-- 原文の音声読み上げ（対応言語のみ） -->
        {#if analysis}
          <div class="flex flex-col space-y-2 rounded border p-4">
            <span class="text-sm font-medium">原文の発音（音声）</span>
            {#if audioSupported}
              <p class="text-muted-foreground text-sm">
                原文（{analysis.detectedSourceLanguage}）の歌詞全文を読み上げます。
              </p>
              <div class="flex flex-wrap items-center gap-3">
                <!-- 一度成功したら再生成不可（ボタン非表示） -->
                {#if audioStatus !== 'ready'}
                  <Button
                    variant="outline"
                    onclick={synthesizeAudio}
                    disabled={audioStatus === 'loading'}
                  >
                    音声を生成
                  </Button>
                {/if}
                {#if audioStatus === 'loading'}
                  <span class="text-muted-foreground inline-flex items-center gap-2 text-sm">
                    <LoaderCircle class="animate-spin" size={16} aria-hidden="true" />
                    音声を生成中…
                  </span>
                {/if}
                {#if audioStatus === 'ready' && audioUrl}
                  <a
                    href={audioUrl}
                    download={audioFileName}
                    class="bg-muted hover:bg-muted/80 inline-flex items-center rounded px-3 py-1.5 text-sm font-medium transition-colors"
                  >
                    MP3 をダウンロード
                  </a>
                {/if}
              </div>
              {#if audioStatus === 'ready' && audioUrl}
                <audio controls src={audioUrl} class="mt-1 w-full"></audio>
              {/if}
              {#if audioError}
                <p class="text-sm text-red-600">{audioError}</p>
              {/if}
            {:else}
              <p class="text-muted-foreground text-sm">
                この言語（{analysis.detectedSourceLanguage}）は音声出力に対応していません。
              </p>
            {/if}
          </div>
        {/if}
      {/if}
    </div>

    <!-- プレビュー（対訳シート: HTML / 重ね書き: PDF） -->
    {#if previewHtml}
      <div class="mt-8">
        <h2 class="mb-2 text-lg font-semibold">プレビュー</h2>
        <iframe
          bind:this={iframeEl}
          srcdoc={previewHtml}
          title="楽譜 対訳・発音プレビュー"
          class="h-[80vh] w-full rounded border"
        ></iframe>
      </div>
    {:else if overlayUrl}
      <div class="mt-8">
        <h2 class="mb-2 text-lg font-semibold">プレビュー</h2>
        <iframe
          src={overlayUrl}
          title="楽譜 注釈付き PDF プレビュー"
          class="h-[80vh] w-full rounded border"
        ></iframe>
      </div>
    {/if}
  </div>
</main>
