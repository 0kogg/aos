import { Link } from "react-router-dom";
import { API_BASE } from "../lib/api";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";

export default function Admin() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-4 py-12 text-ink">
      <Card className="w-full max-w-lg">
        <CardHeader><CardTitle>Admin</CardTitle><CardDescription>The dashboard is being moved into this app. The classic panel is still available.</CardDescription></CardHeader>
        <CardContent className="flex gap-3">
          <Button asChild><a href={`${API_BASE}/admin`} target="_blank" rel="noreferrer">Open classic admin</a></Button>
          <Button asChild variant="outline"><Link to="/">Home</Link></Button>
        </CardContent>
      </Card>
    </main>
  );
}
