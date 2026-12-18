import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, getAccessToken } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";

type AnyRow = Record<string, unknown>;

function str(value: unknown): string {
  return value === null || value === undefined ? "—" : String(value);
}

export default function Admin() {
  const navigate = useNavigate();
  const [ready, setReady] = useState(false);
  const [stats, setStats] = useState<AnyRow>({});
  const [audit, setAudit] = useState<AnyRow[]>([]);
  const [waitlist, setWaitlist] = useState<AnyRow[]>([]);
  const [users, setUsers] = useState<AnyRow[]>([]);
  const [invites, setInvites] = useState<AnyRow[]>([]);
  const [settings, setSettings] = useState<AnyRow>({});
  const [apps, setApps] = useState<AnyRow[]>([]);
  const [posts, setPosts] = useState<AnyRow[]>([]);
  const [message, setMessage] = useState("");
  const [inviteCount, setInviteCount] = useState("1");
  const [inviteUses, setInviteUses] = useState("1");

  function loadDashboard() {
    api<{ stats: AnyRow; recent: AnyRow[] }>("/v1/admin/dashboard", { auth: true })
      .then((res) => { setStats(res.stats); setAudit(res.recent ?? []); })
      .catch((err) => setMessage(String(err)));
  }
  function loadWaitlist(status = "pending") {
    api<{ entries: AnyRow[] }>(`/v1/admin/waitlist?status=${status}`, { auth: true })
      .then((res) => setWaitlist(res.entries ?? []))
      .catch((err) => setMessage(String(err)));
  }
  function loadUsers() {
    api<{ users: AnyRow[] }>("/v1/admin/users", { auth: true })
      .then((res) => setUsers(res.users ?? []))
      .catch((err) => setMessage(String(err)));
  }
  function loadInvites() {
    api<{ invites: AnyRow[] }>("/v1/admin/invites", { auth: true })
      .then((res) => setInvites(res.invites ?? []))
      .catch((err) => setMessage(String(err)));
  }
  function loadSettings() {
    api<{ config: AnyRow }>("/v1/admin/settings", { auth: true })
      .then((res) => setSettings(res.config ?? {}))
      .catch((err) => setMessage(String(err)));
  }
  function loadApps() {
    api<{ apps: AnyRow[] }>("/v1/admin/apps", { auth: true })
      .then((res) => setApps(res.apps ?? []))
      .catch((err) => setMessage(String(err)));
  }
  function loadPosts() {
    api<{ posts: AnyRow[] }>("/v1/admin/posts", { auth: true })
      .then((res) => setPosts(res.posts ?? []))
      .catch((err) => setMessage(String(err)));
  }

  useEffect(() => {
    if (!getAccessToken()) { navigate("/login"); return; }
    api<{ user: { role: string } }>("/v1/aip/auth/me", { auth: true })
      .then((res) => {
        if (res.user.role !== "admin" && res.user.role !== "moderator") {
          setMessage("Staff access required.");
          return;
        }
        setReady(true);
        loadDashboard();
      })
      .catch((err) => setMessage(String(err)));
  }, [navigate]);

  async function act(path: string, method: string, body?: unknown, reload?: () => void) {
    setMessage("");
    try {
      const res = await api<{ invite_code?: string; ok?: boolean }>(path, { method, body, auth: true });
      if (res.invite_code) setMessage(`Invite code: ${res.invite_code}`);
      else setMessage("Saved.");
      reload?.();
      loadDashboard();
    } catch (err) {
      setMessage(String(err));
    }
  }

  if (!ready) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-paper px-4 text-ink">
        <Card><CardHeader><CardTitle>Admin</CardTitle><CardDescription>{message || "Loading..."}</CardDescription></CardHeader></Card>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-paper px-4 py-10 text-ink sm:px-10">
      <div className="mx-auto max-w-6xl">
        <h1 className="border-b-2 border-ink pb-4 text-2xl font-black uppercase tracking-tight">Aurora admin</h1>
        {message && <p className="mt-4 border-2 border-ink px-3 py-2 text-sm font-semibold">{message}</p>}
        <Tabs defaultValue="dashboard" className="mt-6">
          <TabsList className="flex flex-wrap gap-2 border-b border-line">
            <TabsTrigger value="dashboard" onClick={loadDashboard}>Dashboard</TabsTrigger>
            <TabsTrigger value="waitlist" onClick={() => loadWaitlist()}>Waitlist</TabsTrigger>
            <TabsTrigger value="users" onClick={loadUsers}>Users</TabsTrigger>
            <TabsTrigger value="invites" onClick={loadInvites}>Invites</TabsTrigger>
            <TabsTrigger value="settings" onClick={loadSettings}>Settings</TabsTrigger>
            <TabsTrigger value="apps" onClick={loadApps}>Apps</TabsTrigger>
            <TabsTrigger value="posts" onClick={loadPosts}>Posts</TabsTrigger>
            <TabsTrigger value="audit">Audit</TabsTrigger>
          </TabsList>

          <TabsContent value="dashboard">
            <div className="grid gap-4 sm:grid-cols-3">
              {Object.entries(stats).map(([key, value]) => (
                <Card key={key} className="shadow-none"><CardContent><p className="text-3xl font-black">{str(value)}</p><p className="text-xs font-bold uppercase tracking-wide text-[#6c6657]">{key}</p></CardContent></Card>
              ))}
            </div>
            <Card className="mt-5 shadow-none">
              <CardHeader><CardTitle>Recent actions</CardTitle></CardHeader>
              <CardContent className="space-y-1 text-xs">
                {audit.map((row, index) => (
                  <p key={index} className="border-b border-line py-2">{str(row.actor)}: {str(row.action)} {str(row.target)}</p>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="waitlist">
            <Card className="shadow-none">
              <CardHeader><CardTitle>Waitlist</CardTitle><CardDescription>Approve creates a single-use invite code.</CardDescription></CardHeader>
              <CardContent className="space-y-2">
                {waitlist.map((row) => (
                  <div key={str(row.id)} className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2 text-xs">
                    <span><b>{str(row.email)}</b> <span className="text-[#6c6657]">{str(row.minecraft_name)}</span></span>
                    <span className="font-bold uppercase">{str(row.status)} {row.invite_code ? `(${str(row.invite_code)})` : ""}</span>
                    <span className="flex gap-2">
                      {row.status !== "approved" && <Button size="sm" variant="accent" onClick={() => act(`/v1/admin/waitlist/${row.id}/approve`, "POST", {}, () => loadWaitlist())}>Approve</Button>}
                      {row.status !== "rejected" && <Button size="sm" variant="outline" onClick={() => act(`/v1/admin/waitlist/${row.id}/reject`, "POST", {}, () => loadWaitlist())}>Reject</Button>}
                    </span>
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="users">
            <Card className="shadow-none">
              <CardHeader><CardTitle>Users</CardTitle><CardDescription>Role, tier, ban and session controls.</CardDescription></CardHeader>
              <CardContent className="space-y-2">
                {users.map((row) => (
                  <div key={str(row.id)} className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2 text-xs">
                    <span><b>{str(row.handle)}</b> {str(row.email)}</span>
                    <span className="flex items-center gap-2">
                      <select value={str(row.role)} onChange={(e) => act(`/v1/admin/users/${row.id}/role`, "PATCH", { role: e.target.value }, loadUsers)} className="border-2 border-ink bg-white px-2 py-1">
                        {["user", "moderator", "admin"].map((role) => <option key={role}>{role}</option>)}
                      </select>
                      <select value={str(row.tier)} onChange={(e) => act(`/v1/admin/users/${row.id}/tier`, "PATCH", { tier: e.target.value }, loadUsers)} className="border-2 border-ink bg-white px-2 py-1">
                        {["free", "gold"].map((tier) => <option key={tier}>{tier}</option>)}
                      </select>
                      <Button size="sm" variant="outline" onClick={() => act(`/v1/admin/users/${row.id}/ban`, "POST", { action: row.banned_at ? "unban" : "ban", reason: "from admin" }, loadUsers)}>
                        {row.banned_at ? "Unban" : "Ban"}
                      </Button>
                    </span>
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="invites">
            <Card className="shadow-none">
              <CardHeader><CardTitle>Invites</CardTitle></CardHeader>
              <CardContent>
                <div className="mb-4 flex flex-wrap gap-3">
                  <div><Label htmlFor="count">Count</Label><Input id="count" value={inviteCount} onChange={(e) => setInviteCount(e.target.value)} className="w-24" /></div>
                  <div><Label htmlFor="uses">Uses</Label><Input id="uses" value={inviteUses} onChange={(e) => setInviteUses(e.target.value)} className="w-24" /></div>
                  <Button onClick={() => act("/v1/admin/invites", "POST", { count: Number(inviteCount), max_uses: Number(inviteUses) }, loadInvites)}>Create</Button>
                </div>
                {invites.map((row) => (
                  <div key={str(row.code)} className="flex items-center justify-between border-b border-line py-2 text-xs">
                    <code>{str(row.code)} {str(row.uses)}/{str(row.max_uses)} {row.revoked_at ? "revoked" : ""}</code>
                    {!row.revoked_at && <Button size="sm" variant="outline" onClick={() => act(`/v1/admin/invites/${row.code}/revoke`, "POST", {}, loadInvites)}>Revoke</Button>}
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="settings">
            <Card className="shadow-none">
              <CardHeader><CardTitle>Settings</CardTitle></CardHeader>
              <CardContent>
                <form onSubmit={(e) => {
                  e.preventDefault();
                  const data = new FormData(e.currentTarget);
                  act("/v1/admin/settings", "PUT", {
                    registration_mode: data.get("registration_mode"),
                    social_enabled: data.get("social_enabled") === "on",
                    telemetry_enabled: data.get("telemetry_enabled") === "on",
                    min_supported_version: data.get("min_supported_version"),
                  }, loadSettings);
                }} className="space-y-3">
                  <Label htmlFor="registration_mode">Registration mode</Label>
                  <select id="registration_mode" name="registration_mode" defaultValue={str(settings.registration_mode)} className="block border-2 border-ink bg-white px-3 py-2">
                    {["closed", "invite", "open"].map((mode) => <option key={mode}>{mode}</option>)}
                  </select>
                  <label className="block text-sm"><input type="checkbox" name="social_enabled" defaultChecked={settings.social_enabled === "true"} /> Social</label>
                  <label className="block text-sm"><input type="checkbox" name="telemetry_enabled" defaultChecked={settings.telemetry_enabled !== "false"} /> Telemetry</label>
                  <Label htmlFor="min_supported_version">Minimum version</Label>
                  <Input id="min_supported_version" name="min_supported_version" defaultValue={str(settings.min_supported_version)} />
                  <Button type="submit">Save</Button>
                </form>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="apps">
            <Card className="shadow-none">
              <CardHeader><CardTitle>Apps</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {apps.map((row) => (
                  <div key={str(row.id)} className="flex items-center justify-between border-b border-line py-2 text-xs">
                    <span><b>{str(row.name)}</b> {str(row.package_name)}</span>
                    <select value={str(row.status)} onChange={(e) => act(`/v1/admin/apps/${row.id}/status`, "PATCH", { status: e.target.value }, loadApps)} className="border-2 border-ink bg-white px-2 py-1">
                      {["published", "draft", "unlisted"].map((status) => <option key={status}>{status}</option>)}
                    </select>
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="posts">
            <Card className="shadow-none">
              <CardHeader><CardTitle>Posts</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {posts.map((row) => (
                  <div key={str(row.id)} className="flex items-center justify-between border-b border-line py-2 text-xs">
                    <span className="max-w-xl truncate">{str(row.author)}: {str(row.content)}</span>
                    {!row.deleted_at && <Button size="sm" variant="outline" onClick={() => act(`/v1/admin/posts/${row.id}`, "DELETE", {}, loadPosts)}>Delete</Button>}
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="audit">
            <Card className="shadow-none">
              <CardHeader><CardTitle>Audit</CardTitle></CardHeader>
              <CardContent className="space-y-1 text-xs">
                {audit.map((row, index) => (
                  <p key={index} className="border-b border-line py-2">{str(row.created_at)} {str(row.actor)}: {str(row.action)} {str(row.target)} {str(row.detail)}</p>
                ))}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </main>
  );
}
