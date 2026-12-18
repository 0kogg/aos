import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, ApiError, saveTokens } from "../lib/api";
import AuthShell, {
  authButtonClass,
  authErrorClass,
  authFieldClass,
  authLabelClass,
} from "../components/ui/auth-shell";

type Ticket = {
  linked: boolean;
  provider?: string;
  email?: string | null;
  access_token?: string;
  refresh_token?: string;
};

export default function OAuthFinish() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const ticket = params.get("ticket") ?? "";
  const [info, setInfo] = useState<Ticket | null>(null);
  const [error, setError] = useState("");
  const [mode, setMode] = useState("create");

  useEffect(() => {
    api<Ticket>("/v1/aip/oauth/ticket", { method: "POST", body: { ticket } })
      .then((result) => {
        if (result.linked) {
          saveTokens(result.access_token!, result.refresh_token);
          navigate("/account");
          return;
        }
        setInfo(result);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : String(err)));
  }, [ticket, navigate]);

  async function link(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError("");
    try {
      const result = await api<Ticket>("/v1/aip/oauth/link", {
        method: "POST",
        body: {
          ticket,
          mode,
          email: String(data.get("email") ?? ""),
          handle: String(data.get("handle") ?? ""),
          password: String(data.get("password") ?? ""),
          invite_code: String(data.get("invite_code") ?? ""),
        },
      });
      saveTokens(result.access_token!, result.refresh_token);
      navigate("/account");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }

  return (
    <AuthShell
      title={info?.linked ? "Signed in" : "Finish signing in"}
      description={
        info?.linked
          ? "Redirecting to your account."
          : `Connect your ${info?.provider ?? "provider"} identity to Aurora.`
      }
      footer="Your identity stays linked in account settings. You can remove it any time."
    >
      {error && <p className={authErrorClass}>{error}</p>}
      {!info?.linked && (
        <form onSubmit={link}>
          <div className="mb-5 flex gap-2">
            <button type="button" onClick={() => setMode("create")} className={`flex-1 rounded-md border px-3 py-2 text-sm ${mode === "create" ? "border-[#635bff] bg-[#635bff]/5 font-semibold text-[#635bff]" : "border-[#dfe3e8] text-[#697386]"}`}>Create account</button>
            <button type="button" onClick={() => setMode("link")} className={`flex-1 rounded-md border px-3 py-2 text-sm ${mode === "link" ? "border-[#635bff] bg-[#635bff]/5 font-semibold text-[#635bff]" : "border-[#dfe3e8] text-[#697386]"}`}>Link existing</button>
          </div>
          <label className={authLabelClass} htmlFor="email">Email</label>
          <input id="email" name="email" type="email" defaultValue={info?.email ?? ""} required className={authFieldClass} />
          {mode === "create" && (
            <>
              <label className={authLabelClass} htmlFor="handle" style={{ marginTop: 18 }}>Handle</label>
              <input id="handle" name="handle" required pattern="[a-z0-9_]{3,32}" className={authFieldClass} />
            </>
          )}
          <label className={authLabelClass} htmlFor="password" style={{ marginTop: 18 }}>Password</label>
          <input id="password" name="password" type="password" required minLength={8} className={authFieldClass} />
          {mode === "create" && (
            <>
              <label className={authLabelClass} htmlFor="invite_code" style={{ marginTop: 18 }}>Invite code</label>
              <input id="invite_code" name="invite_code" required className={authFieldClass} />
            </>
          )}
          <button type="submit" className={authButtonClass}>Continue</button>
        </form>
      )}
    </AuthShell>
  );
}
