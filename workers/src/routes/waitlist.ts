import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../types";
import { escapeHtml } from "../admin/ui";
import { normalizeEmail, optionalText } from "../lib/http";
import { nowSec, ulid } from "../lib/ids";
import { clientIp, rateLimit } from "../lib/ratelimit";
import { verifyTurnstile } from "../lib/turnstile";
import { OG_PNG_BASE64 } from "../assets/og";

export const site = new Hono<AppEnv>();

const OG_PNG = Uint8Array.from(atob(OG_PNG_BASE64), (ch) => ch.charCodeAt(0));

const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
  "font-src https://fonts.gstatic.com",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://challenges.cloudflare.com https://static.cloudflareinsights.com",
  "frame-src https://challenges.cloudflare.com",
  "connect-src 'self' https://challenges.cloudflare.com https://cloudflareinsights.com",
  "img-src 'self' data:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

const PAGE_CSS = `
:root{
  --ink:#0b0c0a;--paper:#f3eee2;--paper-2:#eae4d4;
  --accent:#d8ff3e;--muted:#9b998d;--line:rgba(243,238,226,.16);
  --sans:"Archivo","Helvetica Neue",Arial,sans-serif;
  --serif:"Instrument Serif","Times New Roman",Times,serif;
}
*{box-sizing:border-box}
body{
  margin:0;background:var(--ink);color:var(--paper);
  font-family:var(--sans);-webkit-font-smoothing:antialiased;
  text-rendering:optimizeLegibility;overflow-x:hidden;
}
a{color:inherit}

/* ---------- hero: just AURORA, stretches on scroll ---------- */
.stage{height:220vh;position:relative}
.sticky{
  position:sticky;top:0;height:100vh;height:100svh;
  display:flex;align-items:center;justify-content:center;
  overflow:hidden;background:
    radial-gradient(1100px 620px at 50% 118%,rgba(216,255,62,.12),transparent 62%),
    radial-gradient(800px 500px at 100% 0%,rgba(216,255,62,.05),transparent 60%),
    var(--ink);
}
.wordmark{
  margin:0;width:max-content;white-space:nowrap;text-align:center;
  font-family:var(--sans);font-weight:900;
  font-stretch:125%;font-variation-settings:"wdth" 125,"wght" 900;
  font-size:13.4vw;line-height:.78;letter-spacing:-.035em;
  text-transform:uppercase;color:var(--paper);
  will-change:transform;transform-origin:50% 50%;
}

/* ---------- waitlist: just the form ---------- */
.waitlist{
  position:relative;z-index:1;min-height:100vh;min-height:100svh;
  display:flex;align-items:center;
  background:
    radial-gradient(900px 520px at 100% 0%,rgba(11,12,10,.06),transparent 60%),
    var(--paper);
  color:var(--ink);
  padding:clamp(56px,8vh,100px) 0;
}
.wl-wrap{width:100%;max-width:600px;margin:0 auto;padding:0 20px}
.wl-card{
  position:relative;background:#fffdf6;border:2px solid var(--ink);
  box-shadow:10px 10px 0 var(--ink);
  padding:clamp(26px,3.6vw,44px);
}
.wl-card::before{
  content:"";position:absolute;left:-2px;right:-2px;top:-2px;height:12px;
  background:var(--accent);border:2px solid var(--ink);border-bottom:0;
}

.flash{
  padding:11px 13px;margin-bottom:16px;border:2px solid;
  font-size:13px;font-weight:600;line-height:1.5;
}
.flash.ok{color:#1d4a36;border-color:#2f6b4f;background:rgba(47,107,79,.1)}
.flash.err{color:#8a281d;border-color:#9b2c20;background:rgba(155,44,32,.09)}

.wl-form label{
  display:block;margin:16px 0 6px;
  font-size:10.5px;font-weight:800;letter-spacing:.17em;text-transform:uppercase;
}
.wl-form label:first-of-type{margin-top:6px}
.wl-form label .opt{font-weight:600;letter-spacing:.04em;text-transform:none;color:#857f6e}
.wl-form input[type=text],
.wl-form input[type=email],
.wl-form textarea{
  width:100%;font-family:var(--sans);font-size:16px;line-height:1.45;color:var(--ink);
  background:#fff;border:2px solid var(--ink);border-radius:0;padding:12px 13px;
  -webkit-appearance:none;appearance:none;
  transition:box-shadow .12s,background .12s;
}
.wl-form textarea{min-height:92px;resize:vertical}
.wl-form input::placeholder,
.wl-form textarea::placeholder{color:#9d9785}
.wl-form input:focus,
.wl-form textarea:focus{outline:none;box-shadow:0 0 0 3px var(--accent)}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.captcha{margin-top:18px;display:flex;justify-content:center}
.wl-form button[type=submit]{
  width:100%;margin-top:20px;min-height:52px;
  display:inline-flex;align-items:center;justify-content:center;gap:10px;
  background:var(--ink);color:var(--accent);border:2px solid var(--ink);border-radius:0;
  font-family:var(--sans);font-weight:900;font-size:12.5px;letter-spacing:.16em;
  text-transform:uppercase;cursor:pointer;
  transition:transform .12s,box-shadow .12s,background .12s,color .12s;
}
.wl-form button[type=submit]:hover{
  background:var(--accent);color:var(--ink);transform:translate(-2px,-2px);
  box-shadow:4px 4px 0 var(--ink);
}
.wl-form button[type=submit]:active{transform:none;box-shadow:none}
.wl-form button[type=submit]:focus-visible{outline:2px dashed var(--ink);outline-offset:3px}

@media (max-width: 767.98px){
  .stage{height:190vh}
  .wl-card{box-shadow:6px 6px 0 var(--ink);padding:22px 18px}
}
@media (max-width: 400px){
  .wl-wrap{padding:0 14px}
  .wl-card{padding:20px 15px}
  .wl-form button[type=submit]{font-size:11.5px;letter-spacing:.13em}
}
@media (prefers-reduced-motion: reduce){
  *{transition:none!important}
}
`;

function renderPage(options: {
  origin: string;
  siteKey?: string;
  flash?: { kind: string; text: string } | null;
}): string {
  const { origin, siteKey, flash } = options;
  const banner = flash
    ? `<div class="flash ${flash.kind === "err" ? "err" : "ok"}">${escapeHtml(flash.text)}</div>`
    : "";
  const captcha = siteKey
    ? `<div class="captcha"><div class="cf-turnstile" data-theme="light" data-size="flexible" data-sitekey="${escapeHtml(siteKey)}"></div></div>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Aurora</title>
<meta name="description" content="Secure messaging, calls, encrypted sync and updates. Invite only.">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Aurora">
<meta property="og:title" content="Aurora">
<meta property="og:description" content="Secure messaging, calls, encrypted sync and updates. Invite only.">
<meta property="og:url" content="${escapeHtml(origin)}/">
<meta property="og:image" content="${escapeHtml(origin)}/og.png">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Aurora wordmark on black">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Aurora">
<meta name="twitter:description" content="Secure messaging, calls, encrypted sync and updates. Invite only.">
<meta name="twitter:image" content="${escapeHtml(origin)}/og.png">
<meta name="theme-color" content="#0b0c0a">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo:ital,wdth,wght@0,62..125,100..900;1,62..125,100..900&family=Instrument+Serif:ital@0;1&display=swap" rel="stylesheet">
<link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet" integrity="sha384-QWTKZyjpPEjISv5WaRU9OFeRpok6YctnYmDr5pNlyT2bRjXh0JMhjY6hW+ALEwIH" crossorigin="anonymous">
<style>${PAGE_CSS}</style>
</head>
<body>

<section class="stage" aria-label="Aurora">
  <div class="sticky">
    <h1 class="wordmark">AURORA</h1>
  </div>
</section>

<section id="waitlist" class="waitlist">
  <div class="wl-wrap">
    <div class="wl-card">
      ${banner}
      <form class="wl-form" method="post" action="/waitlist">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" autocomplete="email" required maxlength="254" placeholder="you@example.com">

        <label for="minecraft_name">Minecraft username <span class="opt">(optional)</span></label>
        <input id="minecraft_name" name="minecraft_name" type="text" autocomplete="off" maxlength="32" autocapitalize="off" spellcheck="false">

        <label for="note">Anything we should know? <span class="opt">(optional)</span></label>
        <textarea id="note" name="note" maxlength="500" placeholder="What would you use Aurora for?"></textarea>

        <div class="hp" aria-hidden="true">
          <label for="website">Website</label>
          <input id="website" name="website" type="text" tabindex="-1" autocomplete="off">
        </div>

        ${captcha}
        <button type="submit">Join the waitlist <span>↗</span></button>
      </form>
    </div>
  </div>
</section>

<script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/ScrollTrigger.min.js"></script>
<script>
(function () {
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce || !window.gsap || !window.ScrollTrigger) return;
  gsap.registerPlugin(ScrollTrigger);
  var stage = document.querySelector(".stage");
  var word = document.querySelector(".wordmark");
  if (!stage || !word) return;
  gsap.fromTo(
    word,
    { scaleX: 1 },
    {
      scaleX: function () {
        return window.innerWidth / word.offsetWidth;
      },
      ease: "none",
      scrollTrigger: {
        trigger: stage,
        start: "top top",
        end: "bottom bottom",
        scrub: 0.4,
        invalidateOnRefresh: true
      }
    }
  );
})();
</script>
</body>
</html>`;
}

function redirectMessage(c: Context<AppEnv>, message: string, kind: "ok" | "err") {
  const query = new URLSearchParams({ msg: message.slice(0, 300), kind });
  return c.redirect(`/?${query.toString()}`, 303);
}

function flashFromUrl(c: Context<AppEnv>) {
  const url = new URL(c.req.url);
  const text = url.searchParams.get("msg");
  if (!text) return null;
  return {
    kind: url.searchParams.get("kind") === "err" ? "err" : "ok",
    text: text.slice(0, 300),
  };
}

site.get("/og.png", (c) => {
  c.header("Content-Type", "image/png");
  c.header("Cache-Control", "public, max-age=86400");
  return c.body(OG_PNG.buffer as ArrayBuffer);
});

site.get("/", (c) => {
  c.header("Content-Security-Policy", PAGE_CSP);
  c.header("Cache-Control", "no-store");
  const siteKey = (c.env.TURNSTILE_SITE_KEY ?? "").trim() || undefined;
  return c.html(
    renderPage({
      origin: new URL(c.req.url).origin,
      siteKey,
      flash: flashFromUrl(c),
    }),
  );
});

site.get("/waitlist", (c) => c.redirect("/", 302));

export const waitlistApi = new Hono<AppEnv>();

waitlistApi.post("/status", async (c) => {
  const limited = await rateLimit(c, "waitlist-status", 10, 3600);
  if (limited) return limited;

  let body: { email?: string; "cf-turnstile-response"?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const email = normalizeEmail(body.email);
  if (!email) return c.json({ error: "invalid email" }, 400);

  const captchaOk = await verifyTurnstile(
    c.env.TURNSTILE_SECRET_KEY,
    body["cf-turnstile-response"],
    c.req.header("cf-connecting-ip") ?? clientIp(c),
  );
  if (!captchaOk) return c.json({ error: "captcha failed" }, 403);

  const row = await c.env.DB.prepare(
    "SELECT status FROM aos_waitlist WHERE email = ?",
  )
    .bind(email)
    .first<{ status: string }>();
  return c.json({ status: row?.status ?? "unknown" });
});

site.post("/waitlist", async (c) => {
  const limited = await rateLimit(c, "waitlist", 5, 3600);
  if (limited) {
    return redirectMessage(c, "Too many submissions — try again later.", "err");
  }

  const parsed = await c.req.parseBody();
  const field = (name: string): string => {
    const value = parsed[name];
    return typeof value === "string" ? value : "";
  };

  // Honeypot: real users never see or fill this field.
  if (field("website").trim() !== "") {
    return redirectMessage(c, "You're on the waitlist. We'll reach out when a spot opens.", "ok");
  }

  const email = normalizeEmail(field("email"));
  if (!email) {
    return redirectMessage(c, "Enter a valid email address.", "err");
  }

  const minecraftName = optionalText(field("minecraft_name"), 32);
  if (minecraftName === null) {
    return redirectMessage(c, "Minecraft username must be at most 32 characters.", "err");
  }
  const note = optionalText(field("note"), 500);
  if (note === null) {
    return redirectMessage(c, "Note must be at most 500 characters.", "err");
  }

  const captchaOk = await verifyTurnstile(
    c.env.TURNSTILE_SECRET_KEY,
    field("cf-turnstile-response"),
    c.req.header("cf-connecting-ip") ?? clientIp(c),
  );
  if (!captchaOk) {
    return redirectMessage(c, "Captcha check failed — please try again.", "err");
  }

  const result = await c.env.DB.prepare(
    `INSERT INTO aos_waitlist (id, email, minecraft_name, note, status, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?)
     ON CONFLICT(email) DO NOTHING`,
  )
    .bind(
      ulid(),
      email,
      minecraftName ? minecraftName : null,
      note ? note : null,
      nowSec(),
    )
    .run();

  if (!result.meta.changes) {
    return redirectMessage(c, "That email is already on the waitlist.", "err");
  }
  return redirectMessage(
    c,
    "You're on the waitlist. We'll reach out when a spot opens.",
    "ok",
  );
});
