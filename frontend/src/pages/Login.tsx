import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError, saveTokens } from "../lib/api";
import AuthShell, {
  authButtonClass,
  authErrorClass,
  authFieldClass,
  authLabelClass,
} from "../components/ui/auth-shell";

export default function Login() {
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
        "/v1/aip/auth/login",
        {
          method: "POST",
          body: {
            email: String(data.get("email") ?? ""),
            password: String(data.get("password") ?? ""),
          },
        },
      );
      saveTokens(res.access_token, res.refresh_token);
      navigate("/account");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not sign in.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Welcome back"
      description="Sign in to manage your Aurora account, devices, and apps."
      footer={
        <>
          New to Aurora? <Link to="/register" className="font-semibold text-[#635bff] hover:underline">Create an account</Link>
        </>
      }
    >
      {error && <p className={authErrorClass}>{error}</p>}
      <form onSubmit={submit}>
        <label className={authLabelClass} htmlFor="email">Email</label>
        <input id="email" name="email" type="email" required autoComplete="email" className={authFieldClass} placeholder="you@example.com" />
        <label className={authLabelClass} htmlFor="password" style={{ marginTop: 18 }}>Password</label>
        <input id="password" name="password" type="password" required autoComplete="current-password" className={authFieldClass} placeholder="Your password" />
        <button type="submit" className={authButtonClass} disabled={busy}>
          {busy ? "Signing in..." : "Sign in"}
        </button>
      </form>
    </AuthShell>
  );
}
