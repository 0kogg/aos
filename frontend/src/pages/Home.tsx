import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { apiForm } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";

export default function Home() {
  const wordRef = useRef<HTMLHeadingElement>(null);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    gsap.registerPlugin(ScrollTrigger);
    const el = wordRef.current;
    const stage = el?.closest(".stage");
    if (!el || !stage) return;
    const animation = gsap.fromTo(
      el,
      { scaleX: 1 },
      {
        scaleX: () => window.innerWidth / el.offsetWidth,
        ease: "none",
        scrollTrigger: {
          trigger: stage,
          start: "top top",
          end: "bottom bottom",
          scrub: 0.4,
          invalidateOnRefresh: true,
        },
      },
    );
    return () => {
      animation.scrollTrigger?.kill();
      animation.kill();
    };
  }, []);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const params = new URLSearchParams();
    for (const key of ["email", "minecraft_name", "note", "website"]) {
      params.set(key, String(data.get(key) ?? ""));
    }
    setBusy(true);
    try {
      setResult(await apiForm("/waitlist", params));
    } catch {
      setResult({ ok: false, message: "Could not submit. Try again." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-ink text-paper">
      <header className="flex items-center justify-between border-b border-white/15 px-4 py-4 sm:px-10">
        <Link to="/" className="text-sm font-extrabold uppercase tracking-[0.24em]">Aurora</Link>
        <nav className="flex items-center gap-4 text-[10px] font-bold uppercase tracking-[0.16em] text-muted sm:gap-6">
          <Link to="/check-status" className="hover:text-paper">Status</Link>
          <Link to="/login" className="hover:text-paper">Sign in</Link>
          <Link to="/register" className="text-accent hover:text-paper">Register</Link>
        </nav>
      </header>

      <section className="stage relative h-[190vh] sm:h-[220vh]">
        <div className="sticky top-0 flex h-screen flex-col overflow-hidden">
          <div className="flex flex-1 items-center justify-center">
            <h1
              ref={wordRef}
              className="w-max whitespace-nowrap text-center font-sans text-[13.4vw] font-black uppercase leading-[0.78] tracking-[-0.035em] will-change-transform"
            >
              Aurora
            </h1>
          </div>
          <div className="flex items-end justify-between gap-4 border-t border-white/15 px-4 py-5 sm:px-10">
            <p className="text-sm text-[#c7c3b5]">
              A quiet, fast online layer for Minecraft.
              <span className="ml-2 font-serif text-xl italic">No noise. Just play.</span>
            </p>
            <a href="#waitlist" className="border-2 border-accent bg-accent px-5 py-3 text-xs font-black uppercase tracking-[0.15em] text-ink">
              Get on the list <span aria-hidden>↓</span>
            </a>
          </div>
        </div>
      </section>

      <section id="waitlist" className="bg-paper px-4 py-20 text-ink sm:px-10 sm:py-28">
        <div className="mx-auto grid max-w-5xl gap-12 lg:grid-cols-2 lg:items-center">
          <div>
            <p className="mb-4 text-[11px] font-extrabold uppercase tracking-[0.24em] text-[#2456d6]">Invite only</p>
            <h2 className="font-sans text-5xl font-black uppercase leading-[0.94] tracking-tight sm:text-7xl">
              Get access.
            </h2>
            <ul className="mt-8 max-w-md border-t-2 border-ink">
              {["Messaging and voice calls", "End to end encrypted sync", "Apps, updates and social"].map((item, i) => (
                <li key={item} className="flex items-baseline gap-4 border-b border-line py-3 text-xs font-extrabold uppercase tracking-[0.12em]">
                  <span className="font-serif text-lg italic">0{i + 1}</span> {item}
                </li>
              ))}
            </ul>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Join the waitlist</CardTitle>
              <CardDescription>Leave your details. We will reach out when a place opens.</CardDescription>
            </CardHeader>
            <CardContent>
              {result && (
                <div className={`mb-4 border-2 px-3 py-2 text-sm font-semibold ${result.ok ? "border-[#2f6b4f] text-[#1d4a36]" : "border-[#9b2c20] text-[#8a281d]"}`}>
                  {result.message}
                </div>
              )}
              <form onSubmit={submit} className="space-y-1">
                <Label htmlFor="email">Email</Label>
                <Input id="email" name="email" type="email" required maxLength={254} placeholder="you@example.com" />
                <Label htmlFor="minecraft_name" className="mt-4">Minecraft username (optional)</Label>
                <Input id="minecraft_name" name="minecraft_name" maxLength={32} autoComplete="off" />
                <Label htmlFor="note" className="mt-4">Anything we should know? (optional)</Label>
                <textarea
                  id="note"
                  name="note"
                  maxLength={500}
                  rows={3}
                  placeholder="What would you use Aurora for?"
                  className="w-full border-2 border-ink bg-white px-3 py-3 text-base outline-none placeholder:text-[#a39b88] focus:shadow-[0_0_0_3px_#d8ff3e]"
                />
                <div className="absolute -left-[9999px] h-px w-px overflow-hidden" aria-hidden="true">
                  <label htmlFor="website">Website</label>
                  <input id="website" name="website" tabIndex={-1} autoComplete="off" />
                </div>
                <Button type="submit" className="mt-6 w-full" disabled={busy}>
                  {busy ? "Submitting" : "Join the waitlist"}
                </Button>
              </form>
              <p className="mt-4 text-xs text-[#6a6658]">
                Already approved? <Link to="/register" className="font-bold underline">Create your account</Link>.
              </p>
            </CardContent>
          </Card>
        </div>
      </section>

      <section className="border-t-2 border-ink bg-paper px-4 py-16 text-ink sm:px-10">
        <div className="mx-auto grid max-w-5xl gap-6 sm:grid-cols-2">
          <div className="border-2 border-ink bg-white p-6">
            <p className="font-serif text-3xl italic">Free</p>
            <p className="mt-3 text-sm text-[#4d4a41]">Messaging, calls, encrypted sync, apps and 150 images.</p>
          </div>
          <div className="border-2 border-ink bg-accent p-6">
            <p className="font-serif text-3xl italic">Gold</p>
            <p className="mt-3 text-sm text-ink">Earned by request. Bigger sync, custom handle, badges, 300 images.</p>
          </div>
        </div>
      </section>

      <footer className="flex justify-between border-t border-white/15 px-4 py-6 text-[10px] font-bold uppercase tracking-[0.18em] text-muted sm:px-10">
        <span>Aurora</span><span>2026</span>
      </footer>
    </div>
  );
}
