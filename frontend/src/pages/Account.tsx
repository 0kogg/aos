import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, clearTokens, getAccessToken } from "../lib/api";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";

type User = {
  id: string;
  email: string;
  handle: string;
  role: string;
  tier: string;
  created_at: number;
};

export default function Account() {
  const navigate = useNavigate();
  const [user, setUser] = useState<User | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!getAccessToken()) {
      navigate("/login");
      return;
    }
    api<{ user: User }>("/v1/aip/auth/me", { auth: true })
      .then((res) => setUser(res.user))
      .catch((err) => setError(String(err)));
  }, [navigate]);

  if (error) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-paper px-4 text-ink">
        <Card><CardHeader><CardTitle>Session expired</CardTitle><CardDescription>{error}</CardDescription></CardHeader></Card>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-paper px-4 py-10 text-ink sm:px-10">
      <div className="mx-auto max-w-3xl">
        <div className="flex items-center justify-between border-b-2 border-ink pb-4">
          <h1 className="text-2xl font-black uppercase tracking-tight">Manage your account</h1>
          <Button variant="outline" size="sm" onClick={() => { clearTokens(); navigate("/login"); }}>Sign out</Button>
        </div>
        <Tabs defaultValue="profile" className="mt-6">
          <TabsList className="flex gap-2 border-b border-line">
            <TabsTrigger value="profile">Profile</TabsTrigger>
            <TabsTrigger value="security">Security</TabsTrigger>
            <TabsTrigger value="devices">Devices</TabsTrigger>
            <TabsTrigger value="apps">Apps</TabsTrigger>
          </TabsList>
          <TabsContent value="profile">
            <Card>
              <CardHeader><CardTitle>Profile</CardTitle><CardDescription>Your Aurora identity.</CardDescription></CardHeader>
              <CardContent className="space-y-2 text-sm">
                <p><span className="font-bold uppercase tracking-wide text-[#6c6657]">Handle:</span> {user?.handle ?? "..."}</p>
                <p><span className="font-bold uppercase tracking-wide text-[#6c6657]">Email:</span> {user?.email ?? "..."}</p>
                <p><span className="font-bold uppercase tracking-wide text-[#6c6657]">Tier:</span> {user?.tier ?? "..."}</p>
                <p><span className="font-bold uppercase tracking-wide text-[#6c6657]">Role:</span> {user?.role ?? "..."}</p>
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="security">
            <Card><CardHeader><CardTitle>Security</CardTitle><CardDescription>Password and session controls arrive in the next roadmap item.</CardDescription></CardHeader></Card>
          </TabsContent>
          <TabsContent value="devices">
            <Card><CardHeader><CardTitle>Devices</CardTitle><CardDescription>Device list and remote sign out arrive in the next roadmap item.</CardDescription></CardHeader></Card>
          </TabsContent>
          <TabsContent value="apps">
            <Card><CardHeader><CardTitle>Apps</CardTitle><CardDescription>Connected apps and OAuth grants arrive after the OAuth provider.</CardDescription></CardHeader></Card>
          </TabsContent>
        </Tabs>
      </div>
    </main>
  );
}
