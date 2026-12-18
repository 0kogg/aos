import { Link } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";

export default function Chat() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-4 py-12 text-ink">
      <Card className="w-full max-w-lg">
        <CardHeader><CardTitle>Web chat</CardTitle><CardDescription>Conversations and messages are the next roadmap item after account settings.</CardDescription></CardHeader>
        <CardContent><Link to="/account" className="text-sm font-bold underline">Back to account</Link></CardContent>
      </Card>
    </main>
  );
}
