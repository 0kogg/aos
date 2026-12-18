import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError, saveTokens } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";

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
      const res = await api<{ access_token: string; refresh_token: string }>("/v1/aip/auth/register", {
        method: "POST",
        body: {
          email: String(data.get("email") ?? ""),
          handle: String(data.get("handle") ?? ""),
          password: String(data.get("password") ?? ""),
          invite_code: String(data.get("invite_code") ?? ""),
        },
      });
      saveTokens(res.access_token, res.refresh_token);
      navigate("/account");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not register.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-4 py-12 text-ink">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Create account</CardTitle>
          <CardDescription>Approved? Enter the invite code you were given.</CardDescription>
        </CardHeader>
        <CardContent>
          {error && <p className="mb-4 border-2 border-[#9b2c20] px-3 py-2 text-sm font-semibold text-[#8a281d]">{error}</p>}
          <form onSubmit={submit} className="space-y-1">
            <Label htmlFor="email">Email</Label>
            <Input id="email" name="email" type="email" required autoComplete="email" />
            <Label htmlFor="handle" className="mt-4">Handle</Label>
            <Input id="handle" name="handle" required pattern="[a-z0-9_]{3,32}" placeholder="yourhandle" />
            <Label htmlFor="password" className="mt-4">Password</Label>
            <Input id="password" name="password" type="password" required minLength={8} autoComplete="new-password" />
            <Label htmlFor="invite_code" className="mt-4">Invite code</Label>
            <Input id="invite_code" name="invite_code" required placeholder="AUR-XXXX-XXXX-XXXX" />
            <Button type="submit" className="mt-6 w-full" disabled={busy}>{busy ? "Creating" : "Create account"}</Button>
          </form>
          <p className="mt-4 text-xs text-[#6a6658]">
            Already registered? <Link to="/login" className="font-bold underline">Sign in</Link>
          </p>
        </CardContent>
      </Card>
    </main>
  );
}
