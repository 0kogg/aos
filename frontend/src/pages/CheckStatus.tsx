import { useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";

type StatusResponse = { status: string };

export default function CheckStatus() {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setStatus(null);
    try {
      const result = await api<StatusResponse>("/v1/waitlist/status", {
        method: "POST",
        body: { email },
      });
      setStatus(result.status);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not check status.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-4 py-12 text-ink">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Check status</CardTitle>
          <CardDescription>See where your waitlist request stands.</CardDescription>
        </CardHeader>
        <CardContent>
          {status && <p className="mb-4 border-2 border-[#2456d6] px-3 py-2 text-sm font-bold uppercase tracking-wide">Status: {status}</p>}
          {error && <p className="mb-4 border-2 border-[#9b2c20] px-3 py-2 text-sm font-semibold text-[#8a281d]">{error}</p>}
          <form onSubmit={submit} className="space-y-1">
            <Label htmlFor="email">Email</Label>
            <Input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            <Button type="submit" className="mt-6 w-full" disabled={busy}>{busy ? "Checking" : "Check status"}</Button>
          </form>
          <p className="mt-4 text-xs text-[#6a6658]">
            <Link to="/" className="font-bold underline">Back</Link>
          </p>
        </CardContent>
      </Card>
    </main>
  );
}
