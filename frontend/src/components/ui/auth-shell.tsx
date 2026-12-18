import type { ReactNode } from "react";

export default function AuthShell({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description: string;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <main className="auth-page relative min-h-screen overflow-hidden text-[#1a1f36]">
      <div className="auth-orb auth-orb-one" aria-hidden="true" />
      <div className="auth-orb auth-orb-two" aria-hidden="true" />
      <div className="auth-grid" aria-hidden="true" />
      <div className="relative z-10 flex min-h-screen items-center justify-center px-4 py-12">
        <div className="auth-card w-full max-w-[430px] rounded-xl bg-white p-8 sm:p-10 shadow-[0_30px_70px_-25px_rgba(60,65,120,0.35)] ring-1 ring-black/5">
          <div className="mb-9 flex items-center gap-2.5">
            <span className="auth-mark">A</span>
            <span className="text-lg font-bold tracking-tight text-[#1a1f36]">Aurora</span>
          </div>
          <h1 className="auth-reveal text-[28px] font-semibold leading-tight tracking-tight">{title}</h1>
          <p className="auth-reveal mt-2 text-sm leading-relaxed text-[#697386]">{description}</p>
          <div className="mt-8">{children}</div>
          <div className="mt-7 border-t border-[#e6e9ef] pt-5 text-xs leading-relaxed text-[#697386]">
            {footer}
          </div>
        </div>
      </div>
    </main>
  );
}

export const authFieldClass =
  "auth-field mt-1.5 w-full rounded-md border border-[#dfe3e8] bg-[#f6f9fc] px-3.5 py-3 text-[15px] text-[#1a1f36] outline-none transition-all duration-200 placeholder:text-[#8b93a7] focus:border-[#635bff] focus:bg-white focus:ring-4 focus:ring-[#635bff]/15";

export const authLabelClass =
  "auth-field block text-[12px] font-semibold uppercase tracking-[0.08em] text-[#4f566b]";

export const authButtonClass =
  "auth-button mt-7 w-full rounded-md bg-[#635bff] px-4 py-3.5 text-sm font-semibold text-white shadow-[0_6px_18px_-6px_rgba(99,91,255,0.6)] transition-all duration-200 hover:-translate-y-0.5 hover:bg-[#5850ec] hover:shadow-[0_10px_24px_-8px_rgba(99,91,255,0.7)] active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-60";

export const authErrorClass =
  "auth-field mb-5 rounded-md border border-[#f5c2c7] bg-[#fff5f5] px-3.5 py-3 text-sm font-medium text-[#b42318]";
