import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError, saveTokens } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";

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
      const res = await api<{ access_token: string; refresh_token: string }>("/v1/aip/auth/login", {
        method: "POST",
        body: {
          email: String(data.get("email") ?? ""),
          password: String(data.get("password") ?? ""),
        },
      });
      saveTokens(res.access_token, res.refresh_token);
      navigate("/account");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not sign in.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-4 py-12 text-ink">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Sign in</CardTitle>
          <CardDescription>Use the account you created with your invite code.</CardDescription>
        </CardHeader>
        <CardContent>
          {error && <p className="mb-4 border-2 border-[#9b2c20] px-3 py-2 text-sm font-semibold text-[#8a281d]">{error}</p>}
          <form onSubmit={submit} className="space-y-1">
            <Label htmlFor="email">Email</Label>
            <Input id="email" name="email" type="email" required autoComplete="email" />
            <Label htmlFor="password" className="mt-4">Password</Label>
            <Input id="password" name="password" type="password" required autoComplete="current-password" />
            <Button type="submit" className="mt-6 w-full" disabled={busy}>{busy ? "Signing in" : "Sign in"}</Button>
          </form>
          <p className="mt-4 text-xs text-[#6a6658]">
            No account? <Link to="/register" className="font-bold underline">Register</Link>
          </p>
        </CardContent>
      </Card>
    </main>
  );
}
