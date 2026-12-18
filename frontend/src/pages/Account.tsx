import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError, clearTokens, getAccessToken } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";

type AnyRow = Record<string, unknown>;
type User = {
  id: string;
  email: string;
  handle: string;
  display_name: string | null;
  role: string;
  tier: string;
  created_at: number;
};
type Session = {
  id: string;
  device_id: string | null;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  current: boolean;
  active: boolean;
};
type Device = {
  id: string;
  platform: string | null;
  name: string | null;
  created_at: number;
  last_seen_at: number | null;
};

function date(value: number): string {
  return new Date(value * 1000).toISOString().slice(0, 16).replace("T", " ");
}

export default function Account() {
  const navigate = useNavigate();
  const [user, setUser] = useState<User | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [grants, setGrants] = useState<AnyRow[]>([]);
  const [clients, setClients] = useState<AnyRow[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  function refresh() {
    api<{ sessions: Session[] }>("/v1/aip/sessions", { auth: true })
      .then((res) => setSessions(res.sessions))
      .catch(() => undefined);
    api<{ devices: Device[] }>("/v1/aip/devices", { auth: true })
      .then((res) => setDevices(res.devices))
      .catch(() => undefined);
  }

  useEffect(() => {
    if (!getAccessToken()) {
      navigate("/login");
      return;
    }
    api<{ user: User }>("/v1/aip/auth/me", { auth: true })
      .then((res) => setUser(res.user))
      .catch((err) => setError(String(err)));
    refresh();
  }, [navigate]);

  function leave() {
    clearTokens();
    navigate("/login");
  }

  async function saveProfile(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setMessage("");
    setError("");
    try {
      await api("/v1/aip/auth/me", {
        method: "PATCH",
        auth: true,
        body: {
          display_name: String(data.get("display_name") ?? "") || null,
          handle: String(data.get("handle") ?? ""),
        },
      });
      setMessage("Profile saved.");
      const res = await api<{ user: User }>("/v1/aip/auth/me", { auth: true });
      setUser(res.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save profile.");
    }
  }

  async function changePassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setMessage("");
    setError("");
    try {
      await api("/v1/aip/auth/password", {
        method: "POST",
        auth: true,
        body: {
          current_password: String(data.get("current") ?? ""),
          new_password: String(data.get("next") ?? ""),
        },
      });
      leave();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not change password.");
    }
  }

  async function revoke(id: string) {
    await api(`/v1/aip/sessions/${encodeURIComponent(id)}`, { method: "DELETE", auth: true });
    refresh();
  }

  async function signOutEverywhere() {
    await api("/v1/aip/sessions", { method: "DELETE", auth: true });
    leave();
  }

  async function panic() {
    if (!window.confirm("Revoke every session and admin sign-in?")) return;
    await api("/v1/aip/security/panic", { method: "POST", auth: true });
    leave();
  }

  async function revokeDevice(id: string) {
    await api(`/v1/aip/devices/${encodeURIComponent(id)}`, { method: "DELETE", auth: true });
    refresh();
  }

  function loadOAuthData() {
    api<{ grants: AnyRow[] }>("/v1/aip/oauth/grants", { auth: true })
      .then((res) => setGrants(res.grants ?? []))
      .catch(() => undefined);
    api<{ clients: AnyRow[] }>("/v1/oauth/clients", { auth: true })
      .then((res) => setClients(res.clients ?? []))
      .catch(() => undefined);
  }

  async function revokeGrant(clientId: string) {
    await api(`/v1/aip/oauth/grants/${encodeURIComponent(clientId)}`, { method: "DELETE", auth: true });
    loadOAuthData();
  }

  async function registerClient(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    try {
      const res = await api<{ client_id: string; client_secret: string }>("/v1/oauth/clients", {
        method: "POST",
        auth: true,
        body: {
          name: String(data.get("name") ?? ""),
          redirect_uris: String(data.get("redirect_uri") ?? "").split(",").map((value) => value.trim()).filter(Boolean),
          scopes: String(data.get("scopes") ?? "profile").split(" ").filter(Boolean),
        },
      });
      setMessage(`Client ${res.client_id} created. Secret: ${res.client_secret}`);
      loadOAuthData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not register client.");
    }
  }

  if (error && !user) {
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
          <Button variant="outline" size="sm" onClick={leave}>Sign out</Button>
        </div>
        {message && <p className="mt-4 border-2 border-[#2f6b4f] px-3 py-2 text-sm font-semibold text-[#1d4a36]">{message}</p>}
        {error && <p className="mt-4 border-2 border-[#9b2c20] px-3 py-2 text-sm font-semibold text-[#8a281d]">{error}</p>}

        <Tabs defaultValue="profile" className="mt-6">
          <TabsList className="flex flex-wrap gap-2 border-b border-line">
            <TabsTrigger value="profile">Profile</TabsTrigger>
            <TabsTrigger value="security">Security</TabsTrigger>
            <TabsTrigger value="devices">Devices</TabsTrigger>
            <TabsTrigger value="apps" onClick={loadOAuthData}>Apps</TabsTrigger>
          </TabsList>

          <TabsContent value="profile">
            <Card>
              <CardHeader><CardTitle>Profile</CardTitle><CardDescription>Your Aurora identity.</CardDescription></CardHeader>
              <CardContent>
                <form onSubmit={saveProfile} className="space-y-1">
                  <Label htmlFor="display_name">Display name</Label>
                  <Input id="display_name" name="display_name" defaultValue={user?.display_name ?? ""} maxLength={64} />
                  <Label htmlFor="handle" className="mt-4">Handle</Label>
                  <Input id="handle" name="handle" defaultValue={user?.handle ?? ""} pattern="[a-z0-9_]{3,32}" />
                  <p className="pt-2 text-xs text-[#6a6658]">Email: {user?.email ?? "..."} | Tier: {user?.tier ?? "..."}</p>
                  <Button type="submit" className="mt-5">Save profile</Button>
                </form>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="security">
            <div className="space-y-5">
              <Card>
                <CardHeader><CardTitle>Change password</CardTitle><CardDescription>This signs out every device.</CardDescription></CardHeader>
                <CardContent>
                  <form onSubmit={changePassword} className="space-y-1">
                    <Label htmlFor="current">Current password</Label>
                    <Input id="current" name="current" type="password" required autoComplete="current-password" />
                    <Label htmlFor="next" className="mt-4">New password</Label>
                    <Input id="next" name="next" type="password" required minLength={8} autoComplete="new-password" />
                    <Button type="submit" className="mt-5">Change password</Button>
                  </form>
                </CardContent>
              </Card>
              <Card>
                <CardHeader><CardTitle>Sessions</CardTitle><CardDescription>Active sign-ins for your account.</CardDescription></CardHeader>
                <CardContent className="space-y-2">
                  {sessions.length === 0 && <p className="text-sm text-[#6a6658]">No sessions.</p>}
                  {sessions.map((session) => (
                    <div key={session.id} className="flex items-center justify-between gap-3 border-b border-line py-2 text-xs">
                      <div>
                        <p className="font-bold">{session.current ? "This device" : (session.device_id ?? "Unknown device")}</p>
                        <p className="text-[#6a6658]">{date(session.created_at)} | {session.active ? "active" : "revoked"}</p>
                      </div>
                      {!session.current && session.active && (
                        <Button variant="outline" size="sm" onClick={() => revoke(session.id)}>Revoke</Button>
                      )}
                    </div>
                  ))}
                  <div className="flex flex-wrap gap-3 pt-3">
                    <Button variant="outline" size="sm" onClick={signOutEverywhere}>Sign out everywhere</Button>
                    <Button variant="outline" size="sm" onClick={panic}>Panic button</Button>
                  </div>
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          <TabsContent value="devices">
            <Card>
              <CardHeader><CardTitle>Devices</CardTitle><CardDescription>No device limit. Remove ones you no longer trust.</CardDescription></CardHeader>
              <CardContent className="space-y-2">
                {devices.length === 0 && <p className="text-sm text-[#6a6658]">No devices registered.</p>}
                {devices.map((device) => (
                  <div key={device.id} className="flex items-center justify-between gap-3 border-b border-line py-2 text-xs">
                    <div>
                      <p className="font-bold">{device.name ?? device.platform ?? device.id}</p>
                      <p className="text-[#6a6658]">{device.platform ?? "unknown"} | last seen {device.last_seen_at ? date(device.last_seen_at) : "never"}</p>
                    </div>
                    <Button variant="outline" size="sm" onClick={() => revokeDevice(device.id)}>Remove</Button>
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="apps">
            <div className="space-y-5">
              <Card>
                <CardHeader><CardTitle>Connected apps</CardTitle><CardDescription>Apps you granted access to. Revoke removes their tokens.</CardDescription></CardHeader>
                <CardContent className="space-y-2">
                  {grants.length === 0 && <p className="text-sm text-[#6a6658]">No connected apps.</p>}
                  {grants.map((grant) => (
                    <div key={String(grant.client_id)} className="flex items-center justify-between border-b border-line py-2 text-xs">
                      <span><b>{String(grant.name ?? grant.client_id)}</b> {String(grant.scopes ?? "")}</span>
                      <Button variant="outline" size="sm" onClick={() => revokeGrant(String(grant.client_id))}>Revoke</Button>
                    </div>
                  ))}
                </CardContent>
              </Card>
              <Card>
                <CardHeader><CardTitle>Your OAuth clients</CardTitle><CardDescription>Register apps that sign in with Aurora.</CardDescription></CardHeader>
                <CardContent>
                  <form onSubmit={registerClient} className="space-y-1">
                    <Label htmlFor="client_name">App name</Label>
                    <Input id="client_name" name="name" required />
                    <Label htmlFor="redirect_uri" className="mt-3">Redirect URI</Label>
                    <Input id="redirect_uri" name="redirect_uri" required placeholder="https://example.com/callback" />
                    <Label htmlFor="scopes" className="mt-3">Scopes (space separated)</Label>
                    <Input id="scopes" name="scopes" defaultValue="profile email" />
                    <Button type="submit" className="mt-5">Register client</Button>
                  </form>
                  <div className="mt-5 space-y-1">
                    {clients.map((client) => (
                      <p key={String(client.client_id)} className="border-b border-line py-2 text-xs"><b>{String(client.name)}</b> {String(client.client_id)}</p>
                    ))}
                  </div>
                </CardContent>
              </Card>
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </main>
  );
}
