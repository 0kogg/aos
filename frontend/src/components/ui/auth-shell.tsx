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
    <main className="auth-page min-h-screen bg-white text-[#0a2540]">
      <div className="flex min-h-screen flex-col">
        <header className="flex items-center justify-between px-6 py-7 sm:px-10">
          <span className="text-[22px] font-bold tracking-[-0.045em] text-[#635bff]">aurora</span>
          <span className="text-[12px] font-medium text-[#697386]">Online Services</span>
        </header>
        <div className="flex flex-1 items-center justify-center px-4 pb-20 pt-4">
          <div className="auth-card w-full max-w-[400px]">
            <h1 className="auth-reveal text-[30px] font-semibold leading-tight tracking-[-0.02em]">
              {title}
            </h1>
            <p className="auth-reveal mt-3 text-[14px] leading-relaxed text-[#425466]">
              {description}
            </p>
            <div className="mt-8">{children}</div>
            <div className="mt-8 text-[12px] leading-relaxed text-[#697386]">{footer}</div>
          </div>
        </div>
      </div>
    </main>
  );
}

export const authLabelClass =
  "auth-field mb-2 block text-[13px] font-semibold text-[#425466]";

export const authFieldClass =
  "auth-field w-full rounded border border-[#e3e8ee] bg-white px-3.5 py-3 text-[15px] text-[#0a2540] outline-none transition-shadow duration-150 placeholder:text-[#a3acbd] focus:border-[#635bff] focus:shadow-[0_0_0_3px_rgba(99,91,255,0.18)]";

export const authButtonClass =
  "auth-button mt-6 w-full rounded bg-[#635bff] px-4 py-3 text-[14px] font-semibold text-white shadow-[0_1px_2px_rgba(10,37,64,0.12)] transition-colors duration-150 hover:bg-[#5850ec] active:bg-[#4f46d6] disabled:cursor-not-allowed disabled:opacity-60";

export const authErrorClass =
  "auth-field mb-5 rounded border border-[#f5c2c7] bg-[#fff5f5] px-3.5 py-3 text-[13px] font-medium text-[#b42318]";
