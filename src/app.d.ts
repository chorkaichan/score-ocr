// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces

declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    // interface PageState {}
    interface Platform {
      // このアプリは R2 を presigned URL 経由で扱うため env バインディングは不要。
      env?: Record<string, never>;
      cf?: CfProperties;
      ctx?: ExecutionContext;
    }
  }
}

export {};
