import { sign, verify } from "hono/jwt";

export interface Claims {
  sub: string;
  sid: string;
  role: string;
  tier: string;
  iss: string;
  iat: number;
  exp: number;
}

const PBKDF2_ITERATIONS = 100_000;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomHex(byteCount = 32): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function pbkdf2(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<string> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

/** Stored format: pbkdf2$sha256$<iterations>$<saltHex>$<hashHex>. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$sha256$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${hash}`;
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 5 || parts[0] !== "pbkdf2" || parts[1] !== "sha256") {
    return false;
  }
  const iterations = parseInt(parts[2], 10);
  const salt = hexToBytes(parts[3]);
  const expected = parts[4];
  const actual = await pbkdf2(password, salt, iterations);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) {
    diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return bytesToHex(new Uint8Array(digest));
}

export async function createAccessToken(
  secret: string,
  issuer: string,
  sub: string,
  sid: string,
  role: string,
  tier = "free",
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Claims = {
    sub,
    sid,
    role,
    tier,
    iss: issuer,
    iat: now,
    exp: now + 900,
  };
  return sign(payload as unknown as Record<string, unknown>, secret);
}

export async function verifyAccessToken(
  token: string,
  secret: string,
  issuer?: string,
): Promise<Claims> {
  const payload = (await verify(token, secret, "HS256")) as unknown as Claims;
  if (issuer && payload.iss !== issuer) {
    throw new Error("token issuer mismatch");
  }
  return payload;
}
