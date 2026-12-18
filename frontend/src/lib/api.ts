const ACCESS_KEY = "aos_access";
const REFRESH_KEY = "aos_refresh";

function apiBase(): string {
  const explicit = import.meta.env.VITE_API_BASE as string | undefined;
  if (explicit) return explicit.replace(/\/$/, "");
  if (import.meta.env.DEV) return "";
  const host = window.location.hostname;
  const apiHost = host.startsWith("api.") ? host : `api.${host}`;
  return `${window.location.protocol}//${apiHost}`;
}

export const API_BASE = apiBase();

export function getAccessToken(): string | null {
  return localStorage.getItem(ACCESS_KEY);
}

export function saveTokens(access: string, refresh?: string | null) {
  localStorage.setItem(ACCESS_KEY, access);
  if (refresh) localStorage.setItem(REFRESH_KEY, refresh);
}

export function clearTokens() {
  localStorage.removeItem(ACCESS_KEY);
  localStorage.removeItem(REFRESH_KEY);
}

export async function apiForm(
  path: string,
  params: URLSearchParams,
): Promise<{ ok: boolean; message: string }> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    redirect: "manual",
  });
  const location = response.headers.get("location") ?? "";
  const url = new URL(location, window.location.origin);
  return {
    ok: url.searchParams.get("kind") !== "err",
    message: url.searchParams.get("msg") ?? (response.ok ? "Done." : "Request failed."),
  };
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.auth) {
    const token = getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    const message =
      data && typeof data === "object" && "error" in data
        ? String((data as { error: unknown }).error)
        : `Request failed (${response.status})`;
    throw new ApiError(response.status, message);
  }
  return data as T;
}
