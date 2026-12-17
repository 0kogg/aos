/**
 * Cloudflare Turnstile server-side verification.
 * Blank secret (local dev) skips verification and accepts all submissions.
 */
export async function verifyTurnstile(
  secret: string | undefined,
  token: string | undefined,
  remoteIp?: string,
): Promise<boolean> {
  const key = (secret ?? "").trim();
  if (!key) return true;
  if (!token || token.length > 4096) return false;

  const form = new URLSearchParams({ secret: key, response: token });
  if (remoteIp) form.set("remoteip", remoteIp);
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
    });
    if (!response.ok) return false;
    const data = (await response.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}
