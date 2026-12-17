/** Small validation helpers shared by the edge routes. */

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

export function normalizeHandle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const handle = raw.trim().toLowerCase().replace(/^@/, "");
  if (!/^[a-z0-9_]{3,32}$/.test(handle)) return null;
  return handle;
}

/** Invite codes are stored uppercase, e.g. AUR-7KQ2-M9XZ. */
export function normalizeInviteCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z0-9-]{6,32}$/.test(code)) return null;
  return code;
}

export function cleanText(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > maxLength) return null;
  return value;
}

export function optionalText(
  raw: unknown,
  maxLength: number,
): string | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length > maxLength) return null;
  return value;
}

/** Absent → undefined, invalid → null, otherwise the normalized URL string. */
export function optionalHttpUrl(
  raw: unknown,
  maxLength: number,
): string | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > maxLength) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function parseLimit(raw: string | undefined, fallback = 50, max = 100): number {
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

export function parseOffset(raw: string | undefined): number {
  const parsed = raw ? Number.parseInt(raw, 10) : 0;
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

export function parseBooleanFlag(raw: unknown): boolean {
  return raw === true || raw === 1 || raw === "true" || raw === "1";
}
