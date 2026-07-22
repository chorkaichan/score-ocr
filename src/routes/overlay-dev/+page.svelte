<script lang="ts">
  // dev 限定の回帰ハーネス（設計 §11）。Claude/Turnstile/R2 を介さず、reference PDF と
  // キャッシュ済み analysis.json を buildOverlayPdf に直接流し、ブラウザ版パイプラインを検証する。
  // Node/Bun 版（scripts/score-lab-overlay/run.ts のログ）と統計を突合する。
  // 参照アセットは static/score-lab/dev/（gitignore・非デプロイ）に置く。
  import { dev } from '$app/environment';
  import type { OverlayStage, OverlayStats } from '$lib/score-lab/overlay/pipeline';
  import type { ScoreAnalysis } from '$lib/score-lab/types';

  interface Case {
    label: string;
    base: string; // static/score-lab/dev/<base>.pdf, <base>.analysis.json
    targetLang: string;
    reflow: boolean;
    note: string;
  }

  // 訳先: ja=Zen Maru Gothic 全埋め込み、en=Charis SIL サブセット。いずれも字形描画を検証できる。
  const CASES: Case[] = [
    {
      label: 'sicut (Latin→ja・no reflow)',
      base: 'sicut',
      targetLang: 'ja',
      reflow: false,
      note: '検出/照合の基準。日本語訳=ZenMaru全埋め込みで描画確認'
    },
    {
      label: 'richte (German→ja・reflow)',
      base: 'richte',
      targetLang: 'ja',
      reflow: true,
      note: 'reflow必須。日本語訳の全埋め込み描画'
    },
    {
      label: 'furusato (ja→en・reflow・有節・CJK原文)',
      base: 'furusato',
      targetLang: 'en',
      reflow: true,
      note: 'cMap必須（ひらがな消失なし）＋英訳=Charis SIL'
    },
    { label: 'yume (ja→en)', base: 'yume', targetLang: 'en', reflow: false, note: '英訳描画OK' },
    {
      label: 'lieder (German→ja・有節・reflow)',
      base: 'lieder',
      targetLang: 'ja',
      reflow: true,
      note: '3節縦積み＋日本語訳の全埋め込み'
    }
  ];

  let dpi = $state(200);
  let running = $state(false);
  let progress = $state('');
  let stats = $state<OverlayStats | null>(null);
  let elapsedMs = $state(0);
  let pdfUrl = $state('');
  let errorMsg = $state('');
  let currentLabel = $state('');

  async function run(c: Case) {
    if (running) return;
    running = true;
    errorMsg = '';
    stats = null;
    progress = '開始…';
    currentLabel = c.label;
    if (pdfUrl) {
      URL.revokeObjectURL(pdfUrl);
      pdfUrl = '';
    }
    const t0 = performance.now();
    try {
      const [pdfRes, anRes] = await Promise.all([
        fetch(`/score-lab/dev/${c.base}.pdf`),
        fetch(`/score-lab/dev/${c.base}.analysis.json`)
      ]);
      if (!pdfRes.ok || !anRes.ok)
        throw new Error('参照アセットの取得に失敗（static/score-lab/dev/ に配置したか確認）');
      const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
      const analysis = (await anRes.json()) as ScoreAnalysis;

      const { runOverlayPipeline } = await import('$lib/score-lab/overlay/pipeline');
      const onProgress = (stage: OverlayStage, done: number, total: number) => {
        progress = `${stage} ${done}/${total}`;
      };
      const result = await runOverlayPipeline(pdfBytes, analysis, {
        targetLang: c.targetLang,
        dpi,
        reflow: c.reflow,
        onProgress
      });
      elapsedMs = Math.round(performance.now() - t0);
      stats = result.stats;
      const blob = new Blob([new Uint8Array(result.pdf)], { type: 'application/pdf' });
      pdfUrl = URL.createObjectURL(blob);
      progress = '完了';
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
      progress = 'エラー';
    } finally {
      running = false;
    }
  }
</script>

<svelte:head>
  <title>score-lab overlay 回帰ハーネス (dev)</title>
  <meta name="robots" content="noindex,nofollow" />
</svelte:head>

{#if !dev}
  <main class="mx-4 mt-10">
    <p>この回帰ハーネスは開発環境（dev）でのみ利用できます。</p>
  </main>
{:else}
  <main class="mx-auto mt-6 w-full max-w-5xl px-4">
    <h1 class="mb-2 text-2xl font-bold">score-lab overlay 回帰ハーネス</h1>
    <p class="text-muted-foreground mb-4 text-sm">
      reference PDF + キャッシュ済み解析を buildOverlayPdf に直接流し、Node 版 run.ts
      のログと統計を突合します。
    </p>

    <div class="mb-4 flex items-center gap-3">
      <label for="dpi" class="text-sm font-medium">DPI</label>
      <input
        id="dpi"
        type="number"
        bind:value={dpi}
        min="72"
        max="400"
        step="8"
        class="w-24 rounded border px-2 py-1"
      />
      {#if running}<span class="text-sm">実行中: {currentLabel} — {progress}</span>{/if}
    </div>

    <div class="mb-6 flex flex-col gap-2">
      {#each CASES as c (c.base + c.targetLang)}
        <button
          class="hover:bg-muted/60 flex flex-col items-start rounded border px-3 py-2 text-left disabled:opacity-50"
          onclick={() => run(c)}
          disabled={running}
        >
          <span class="font-medium">{c.label}</span>
          <span class="text-muted-foreground text-xs">{c.note}</span>
        </button>
      {/each}
    </div>

    {#if errorMsg}
      <p class="mb-4 text-sm text-red-600">エラー: {errorMsg}</p>
    {/if}

    {#if stats}
      <div class="mb-4 rounded border p-4 text-sm">
        <h2 class="mb-2 font-semibold">統計（{currentLabel}） — {elapsedMs}ms</h2>
        <pre class="overflow-x-auto">{JSON.stringify(stats, null, 2)}</pre>
      </div>
    {/if}

    {#if pdfUrl}
      <div class="mb-2 flex items-center gap-3">
        <a
          href={pdfUrl}
          download={`${currentLabel}.pdf`}
          class="bg-muted hover:bg-muted/80 rounded px-3 py-1.5 text-sm font-medium"
        >
          PDF をダウンロード
        </a>
      </div>
      <iframe src={pdfUrl} title="overlay 出力" class="h-[80vh] w-full rounded border"></iframe>
    {/if}
  </main>
{/if}
