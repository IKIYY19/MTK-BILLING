import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { Bot, Check, Copy, Plus, Send, Sparkles, Trash2, Wrench, X } from "lucide-react";
import { getToken } from "../lib/auth";
import "./ai-assistant.css";

const API_URL = import.meta.env.VITE_API_URL || "/api";

const SUGGESTIONS = [
  "Summarise today's revenue and active customers",
  "Who has overdue invoices?",
  "Ping my router and tell me if it replies",
  "Show me the router's CPU and memory",
  "Create a customer called Test User with phone 0700000000",
];

function inlineFormat(text) {
  const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean);
  return parts.map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

function AnswerBody({ text, streaming }) {
  const lines = String(text || "").split("\n");
  const blocks = [];
  let list = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const bullet = line.match(/^\s*(?:[\*\-]\s+|•\s+)(.*)$/);
    if (bullet) {
      if (!list) {list = [];}
      list.push(bullet[1]);
      continue;
    }
    if (list) {
      blocks.push(<ul key={`ul-${i}`}>{list.map((item, j) => <li key={j}>{inlineFormat(item)}</li>)}</ul>);
      list = null;
    }
    if (!line.trim()) {continue;}
    if (/^#{1,4}\s/.test(line)) {
      blocks.push(<h4 key={`h-${i}`}>{inlineFormat(line.replace(/^#{1,4}\s/, ""))}</h4>);
    } else {
      blocks.push(<p key={`p-${i}`}>{inlineFormat(line)}</p>);
    }
  }
  if (list) {
    blocks.push(<ul key="ul-last">{list.map((item, j) => <li key={j}>{inlineFormat(item)}</li>)}</ul>);
  }
  return (
    <div className="ai-answer">
      {blocks.length === 0 && <p>{streaming ? "Thinking…" : ""}</p>}
      {blocks}
      {streaming && <span className="ai-cursor" aria-hidden="true" />}
    </div>
  );
}

export default function AiAssistant() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(null);
  const bottomRef = useRef(null);

  useEffect(() => {
    if (!open) {return;}
    axios
      .get(`${API_URL}/ai/status`)
      .then((res) => setStatus(res.data))
      .catch(() => setStatus({ configured: false }));
  }, [open]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, busy]);

  useEffect(() => {
    if (!open) {return;}
    const handler = (event) => { if (event.key === "Escape") {setOpen(false);} };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open]);

  const newChat = () => {
    setMessages([]);
    setInput("");
    setCopied(null);
  };

  const copy = async (text, index) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(index);
      setTimeout(() => setCopied(null), 1500);
    } catch { /* clipboard unavailable */ }
  };

  const send = async (event, preset) => {
    event?.preventDefault?.();
    const text = String(preset || input).trim();
    if (!text || busy) {return;}
    const history = messages.slice(-8).map(({ role, content }) => ({ role, content }));
    const replyIndex = messages.length + 1;
    setMessages((prev) => [
      ...prev,
      { role: "user", content: text, at: new Date() },
      { role: "assistant", content: "", at: new Date(), tools: [] },
    ]);
    setInput("");
    setBusy(true);
    let full = "";
    let tools = [];
    try {
      const response = await fetch(`${API_URL}/ai/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${getToken() || ""}`,
        },
        body: JSON.stringify({ message: text, history, stream: true }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || `Request failed (${response.status})`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) {break;}
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) {continue;}
          let payload;
          try { payload = JSON.parse(trimmed.slice(5).trim()); }
          catch { continue; }
          if (payload.error) {throw new Error(payload.error);}
          if (payload.token) {
            full += payload.token;
            setMessages((prev) => prev.map((m, i) =>
              i === replyIndex ? { ...m, content: full } : m,
            ));
          }
          if (payload.done) {
            tools = payload.tools_used || [];
            const answer = payload.answer || full;
            setMessages((prev) => prev.map((m, i) =>
              i === replyIndex ? { ...m, content: answer, tools } : m,
            ));
            return;
          }
        }
      }
    } catch (error) {
      setMessages((prev) => prev.map((m, i) =>
        i === replyIndex ? {
          ...m,
          content: error.message || "The AI assistant is unavailable.",
          error: true,
        } : m,
      ));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        className="ai-launcher"
        onClick={() => setOpen(true)}
        aria-label="Open AI billing assistant"
        title="Ask the billing assistant"
      >
        <Sparkles aria-hidden="true" />
        <span>Ask AI</span>
      </button>
    );
  }

  return (
    <div className="ai-drawer-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) {setOpen(false);} }}>
      <aside className="ai-drawer" role="dialog" aria-label="AI billing assistant">
        <header className="ai-drawer-header">
          <div className="ai-drawer-title">
            <span className="ai-drawer-avatar"><Sparkles aria-hidden="true" /></span>
            <div>
              <strong>Billing assistant</strong>
              <span>
                {status?.configured
                  ? `${status.model || "AI model"}${status.allow_writes ? " · Full access" : " · Read-only"}`
                  : "AI billing assistant"}
              </span>
            </div>
          </div>
          <div className="ai-drawer-header-actions">
            <button type="button" onClick={newChat} className="ai-icon-button" aria-label="New chat" title="New chat">
              <Plus aria-hidden="true" />
            </button>
            <button type="button" onClick={() => setOpen(false)} className="ai-icon-button" aria-label="Close assistant" title="Close">
              <X aria-hidden="true" />
            </button>
          </div>
        </header>

        {status && !status.configured && (
          <div className="ai-drawer-notice">
            AI is not configured. Add your credentials under <strong>Integrations → AI Assistant</strong>, then switch it Active.
          </div>
        )}
        {status?.allow_writes && (
          <div className="ai-drawer-access">Full access enabled — every create, update or delete is audited.</div>
        )}

        <div className="ai-drawer-messages">
          {messages.length === 0 ? (
            <div className="ai-drawer-empty">
              <span className="ai-empty-icon"><Bot aria-hidden="true" /></span>
              <strong>How can I help?</strong>
              <p>Ask about customers, payments, subscriptions, routers or network reachability.</p>
              <div className="ai-drawer-suggestions">
                {SUGGESTIONS.map((s) => (
                  <button key={s} type="button" onClick={(e) => send(e, s)}>
                    <Sparkles aria-hidden="true" /> {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, i) => (
              <div key={`${m.role}-${i}`} className={`ai-message ai-message-${m.role}${m.error ? " ai-message-error" : ""}`}>
                <div className="ai-message-top">
                  <span className="ai-message-label">{m.role === "user" ? "You" : "Assistant"}</span>
                  {m.at && <span className="ai-message-time">{m.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>}
                </div>
                <AnswerBody text={m.content} streaming={busy && i === messages.length - 1} />
                {m.role === "assistant" && m.tools?.length > 0 && (
                  <div className="ai-tools">
                    <Wrench aria-hidden="true" />
                    {m.tools.map((tool, j) => <span key={j}>{tool.replace(/_/g, " ")}</span>)}
                  </div>
                )}
                {m.role === "assistant" && m.content && !busy && (
                  <button
                    type="button"
                    className="ai-copy"
                    onClick={() => copy(m.content, i)}
                    aria-label="Copy answer"
                    title="Copy answer"
                  >
                    {copied === i ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                  </button>
                )}
              </div>
            ))
          )}
          <div ref={bottomRef} />
        </div>

        {messages.length > 0 && (
          <button type="button" className="ai-clear" onClick={newChat}>
            <Trash2 aria-hidden="true" /> Clear conversation
          </button>
        )}

        <form className="ai-drawer-form" onSubmit={send}>
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={busy ? "Assistant is replying…" : "Ask about your billing data…"}
            aria-label="Message the AI assistant"
            maxLength={2000}
            disabled={busy}
          />
          <button type="submit" disabled={busy || !input.trim()} aria-label="Send message">
            {busy ? <span className="ai-sending" /> : <Send aria-hidden="true" />}
          </button>
        </form>
      </aside>
    </div>
  );
}
