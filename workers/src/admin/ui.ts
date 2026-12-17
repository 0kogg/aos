/** Server-rendered admin UI: layout, escaping and small formatting helpers. */

export interface AdminUser {
  id: string;
  email: string;
  handle: string;
  role: string;
  sessionId: string;
}

export interface Flash {
  kind: "ok" | "err";
  text: string;
}

export function isAdmin(user: AdminUser): boolean {
  return user.role === "admin";
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function formatTime(seconds: number | null | undefined): string {
  if (!seconds) return "—";
  return `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function flashFrom(url: URL): Flash | null {
  const text = url.searchParams.get("msg");
  if (!text) return null;
  return {
    kind: url.searchParams.get("kind") === "err" ? "err" : "ok",
    text: text.slice(0, 300),
  };
}

const NAV: Array<[href: string, label: string, adminOnly: boolean]> = [
  ["/admin/dashboard", "Dashboard", false],
  ["/admin/users", "Users", false],
  ["/admin/waitlist", "Waitlist", true],
  ["/admin/invites", "Invites", true],
  ["/admin/apps", "Apps", false],
  ["/admin/posts", "Posts", false],
  ["/admin/settings", "Settings", true],
  ["/admin/audit", "Audit", true],
];

const CSS = `
:root{color-scheme:light dark;--bg:#f6f6f7;--panel:#fff;--ink:#16181d;--muted:#5f6673;
--line:#dcdfe4;--accent:#2456d6;--danger:#b42318;--ok:#087443;--radius:8px}
@media (prefers-color-scheme:dark){:root{--bg:#14161a;--panel:#1c1f25;--ink:#e8eaee;
--muted:#9aa2af;--line:#2e333c;--accent:#7aa2ff;--danger:#ff8a80;--ok:#5fd39b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:16px;padding:12px 20px;
background:var(--panel);border-bottom:1px solid var(--line)}
header .brand{font-weight:650;text-decoration:none;color:var(--ink);margin-right:8px}
nav{display:flex;flex-wrap:wrap;gap:4px}
nav a{padding:6px 10px;border-radius:6px;text-decoration:none;color:var(--muted)}
nav a:hover{background:var(--bg);color:var(--ink)}
nav a.active{background:var(--bg);color:var(--ink);font-weight:600}
header .who{margin-left:auto;color:var(--muted);font-size:13px}
main{max-width:1100px;margin:0 auto;padding:24px 20px 60px}
h1{font-size:20px;margin:0 0 16px}
h2{font-size:16px;margin:28px 0 10px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);
padding:16px;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:14px}
.stat b{display:block;font-size:24px;line-height:1.2}
.stat span{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}
table{width:100%;border-collapse:collapse;background:var(--panel);
border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);
vertical-align:middle;font-size:13px}
th{color:var(--muted);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
tr:last-child td{border-bottom:0}
td code{font-size:12px}
input,select,textarea{font:inherit;color:inherit;background:var(--panel);
border:1px solid var(--line);border-radius:6px;padding:6px 8px}
input[type=text],input[type=email],input[type=password]{min-width:220px}
button{font:inherit;cursor:pointer;border:1px solid var(--line);background:var(--panel);
color:var(--ink);border-radius:6px;padding:6px 12px}
button:hover{border-color:var(--muted)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.danger{color:var(--danger);border-color:var(--danger)}
form.inline{display:inline-flex;gap:6px;align-items:center;margin:0}
.flash{padding:10px 14px;border-radius:var(--radius);margin-bottom:16px;border:1px solid}
.flash.ok{color:var(--ok);border-color:var(--ok);background:transparent}
.flash.err{color:var(--danger);border-color:var(--danger);background:transparent}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;border:1px solid var(--line);
font-size:12px;color:var(--muted)}
.badge.admin{color:var(--accent);border-color:var(--accent)}
.badge.banned{color:var(--danger);border-color:var(--danger)}
.muted{color:var(--muted)}
.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.pre{white-space:pre-wrap;overflow-wrap:anywhere}
.pager{display:flex;gap:8px;align-items:center;margin-top:12px}
.pager a{padding:5px 10px;border:1px solid var(--line);border-radius:6px;
text-decoration:none;color:var(--ink)}
.login{max-width:380px;margin:8vh auto}
.login label{display:block;margin:12px 0 4px;color:var(--muted);font-size:13px}
.login input{width:100%}
.login button{width:100%;margin-top:18px}
.hint{color:var(--muted);font-size:12px;margin-top:10px}
`.trim();

export function layout(options: {
  title: string;
  user?: AdminUser;
  active?: string;
  flash?: Flash | null;
  body: string;
}): string {
  const { title, user, active, flash, body } = options;
  const nav = user
    ? NAV.filter(([, , adminOnly]) => !adminOnly || isAdmin(user))
        .map(
          ([href, label]) =>
            `<a href="${href}"${active === href ? ' class="active"' : ""}>${label}</a>`,
        )
        .join("")
    : "";
  const header = user
    ? `<header>
  <a class="brand" href="/admin/dashboard">Aurora admin</a>
  <nav>${nav}</nav>
  <span class="who">${escapeHtml(user.handle)} · ${escapeHtml(user.role)}</span>
  <form method="post" action="/admin/logout"><button>Sign out</button></form>
</header>`
    : "";
  const banner = flash
    ? `<div class="flash ${flash.kind}">${escapeHtml(flash.text)}</div>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Aurora admin</title>
<style>${CSS}</style>
</head>
<body>
${header}
<main>
${banner}
${body}
</main>
</body>
</html>`;
}

export function pager(
  basePath: string,
  page: number,
  pageSize: number,
  total: number,
  extra: Record<string, string> = {},
): string {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return "";
  const link = (target: number, label: string) => {
    const params = new URLSearchParams({ ...extra, page: String(target) });
    return `<a href="${basePath}?${params.toString()}">${label}</a>`;
  };
  const prev = page > 1 ? link(page - 1, "← prev") : `<span class="muted">← prev</span>`;
  const next = page < pages ? link(page + 1, "next →") : `<span class="muted">next →</span>`;
  return `<div class="pager">${prev}<span class="muted">page ${page} / ${pages}</span>${next}</div>`;
}
