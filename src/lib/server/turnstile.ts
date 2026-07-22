import { dev } from '$app/environment';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/**
 * Cloudflare Turnstile トークンを検証する。
 * トークンが falsy の場合や fetch 失敗時は false を返す（フェイルクローズ）。
 * dev モードでは検証をスキップして true を返す。
 */
export async function verifyTurnstileToken(
  token: string | null | undefined,
  secretKey: string
): Promise<boolean> {
  if (dev) {
    return true;
  }

  if (!token) {
    return false;
  }

  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        secret: secretKey,
        response: token
      })
    });
    const result = (await response.json()) as { success: boolean };
    return result.success;
  } catch {
    return false;
  }
}
