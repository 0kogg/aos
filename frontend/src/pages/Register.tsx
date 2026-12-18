import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError, saveTokens } from "../lib/api";
import AuthShell, {
  authButtonClass,
  authErrorClass,
  authFieldClass,
  authLabelClass,
} from "../components/ui/auth-shell";

export default function Register() {
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const res = await api<{ access_token: string; refresh_token: string }>(
        "/v1/aip/auth/register",
        {
          method: "POST",
          body: {
            email: String(data.get("email") ?? ""),
            handle: String(data.get("handle") ?? ""),
            password: String(data.get("password") ?? ""),
            invite_code: String(data.get("invite_code") ?? ""),
          },
        },
      );
      saveTokens(res.access_token, res.refresh_token);
      navigate("/account");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not register.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Create your account"
      description="Approved? Enter the invite code you were given to get started."
      footer={
        <>
          Already registered? <Link to="/login" className="font-semibold text-[#635bff] hover:underline">Sign in</Link>
        </>
      }
    >
      {error && <p className={authErrorClass}>{error}</p>}
      <form onSubmit={submit}>
        <label className={authLabelClass} htmlFor="email">Email</label>
        <input id="email" name="email" type="email" required autoComplete="email" className={authFieldClass} placeholder="you@example.com" />
        <label className={authLabelClass} htmlFor="handle" style={{ marginTop: 18 }}>Handle</label>
        <input id="handle" name="handle" required pattern="[a-z0-9_]{3,32}" className={authFieldClass} placeholder="yourhandle" />
        <label className={authLabelClass} htmlFor="password" style={{ marginTop: 18 }}>Password</label>
        <input id="password" name="password" type="password" required minLength={8} autoComplete="new-password" className={authFieldClass} placeholder="At least 8 characters" />
        <label className={authLabelClass} htmlFor="invite_code" style={{ marginTop: 18 }}>Invite code</label>
        <input id="invite_code" name="invite_code" required className={authFieldClass} placeholder="AUR-XXXX-XXXX-XXXX" />
        <button type="submit" className={authButtonClass} disabled={busy}>
          {busy ? "Creating..." : "Create account"}
        </button>
      </form>
    </AuthShell>
  );
}
