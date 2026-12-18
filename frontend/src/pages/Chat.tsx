import { useEffect, useRef, useState } from "react";
import { API_BASE, getAccessToken } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";

type Conversation = {
  id: string;
  kind: string;
  name: string | null;
  created_by: string;
  created_at_ms: number;
};
type ChatMessage = {
  id: number;
  conv_id: string;
  sender_id: string;
  client_msg_id: string;
  content_b64: string;
  timestamp_ms: number;
};

function utf8ToBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  bytes.forEach((byte) => (binary += String.fromCharCode(byte)));
  return btoa(binary);
}

function base64ToText(value: string): string {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function wsBase(): string {
  const explicit = import.meta.env.VITE_WS_BASE as string | undefined;
  if (explicit) return explicit.replace(/\/$/, "");
  if (import.meta.env.DEV) {
    return (import.meta.env.VITE_WS_BASE as string | undefined) ?? "ws://127.0.0.1:8082";
  }
  const url = new URL(API_BASE);
  url.hostname = url.hostname.startsWith("api.") ? `msg.${url.hostname.slice(4)}` : `msg.${url.hostname}`;
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

export default function Chat() {
  const socketRef = useRef<WebSocket | null>(null);
  const activeRef = useRef<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState("");
  const [status, setStatus] = useState("Connecting");
  const [notification, setNotification] = useState<{ title: string; body: string } | null>(null);

  useEffect(() => {
    const token = getAccessToken();
    if (!token) {
      setStatus("Sign in first");
      return;
    }
    const ws = new WebSocket(
      `${wsBase()}/v1/ams/ws?format=json&token=${encodeURIComponent(token)}`,
    );
    socketRef.current = ws;

    ws.onopen = () => setStatus("Connected");
    ws.onclose = () => setStatus("Disconnected");
    ws.onmessage = (event) => {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(event.data as string);
      } catch {
        return;
      }
      switch (data.type) {
        case "auth_ok":
          ws.send(JSON.stringify({ type: "conversations" }));
          break;
        case "conversations": {
          const list = data.conversations as Conversation[];
          setConversations(list);
          if (list.length > 0) {
            activeRef.current = list[0].id;
            setActive(list[0].id);
            ws.send(JSON.stringify({ type: "messages", conv_id: list[0].id }));
          }
          break;
        }
        case "history":
          if (data.conv_id === activeRef.current) {
            setMessages(data.messages as ChatMessage[]);
          }
          break;
        case "notification":
          setNotification({ title: String(data.title ?? "Aurora"), body: String(data.body ?? "") });
          break;
        case "messages": {
          const incoming = data.messages as ChatMessage[];
          setMessages((current) => [...current, ...incoming]);
          break;
        }
        case "error":
        case "auth_error":
          setStatus(String(data.message ?? "Error"));
          break;
      }
    };
    return () => ws.close();
  }, []);

  function select(id: string) {
    activeRef.current = id;
    setActive(id);
    setMessages([]);
    socketRef.current?.send(JSON.stringify({ type: "messages", conv_id: id }));
  }

  function send(event: React.FormEvent) {
    event.preventDefault();
    if (!active || !text.trim()) return;
    socketRef.current?.send(
      JSON.stringify({
        type: "send",
        conv_id: active,
        client_msg_id: crypto.randomUUID(),
        content_b64: utf8ToBase64(text),
        kind: "text",
      }),
    );
    setText("");
  }

  return (
    <main className="flex h-screen bg-ink text-paper">
      {notification && (
        <div className="fixed right-4 top-4 z-50 max-w-sm border border-accent bg-[#151713] p-4 shadow-lg">
          <div className="flex items-start justify-between gap-4">
            <div><p className="text-xs font-bold uppercase tracking-wide text-accent">{notification.title}</p><p className="mt-1 text-sm">{notification.body}</p></div>
            <button onClick={() => setNotification(null)} className="text-muted hover:text-paper" aria-label="Dismiss">x</button>
          </div>
        </div>
      )}
      <aside className="w-64 shrink-0 border-r border-white/15 p-4">
        <h1 className="mb-5 text-lg font-black uppercase tracking-wide">Aurora chat</h1>
        <p className="mb-3 text-[10px] font-bold uppercase tracking-[0.16em] text-muted">{status}</p>
        {conversations.length === 0 && <p className="text-sm text-muted">No conversations yet.</p>}
        {conversations.map((conversation) => (
          <button
            key={conversation.id}
            onClick={() => select(conversation.id)}
            className={`mb-1 w-full border px-3 py-2 text-left text-xs ${active === conversation.id ? "border-accent text-accent" : "border-white/15"}`}
          >
            {conversation.name ?? conversation.kind}
          </button>
        ))}
      </aside>
      <section className="flex flex-1 flex-col">
        <div className="flex-1 space-y-2 overflow-y-auto p-6">
          {messages.map((message) => (
            <div key={message.id} className="border border-white/15 p-3 text-sm">
              <span className="mr-2 text-[10px] font-bold uppercase tracking-wide text-accent">{message.sender_id.slice(0, 8)}</span>
              {base64ToText(message.content_b64)}
            </div>
          ))}
        </div>
        <form onSubmit={send} className="flex gap-2 border-t border-white/15 p-4">
          <Input value={text} onChange={(event) => setText(event.target.value)} placeholder="Message" />
          <Button type="submit" variant="accent">Send</Button>
        </form>
      </section>
    </main>
  );
}
