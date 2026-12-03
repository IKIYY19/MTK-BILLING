import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { Bot, Send, Sparkles, X } from "lucide-react";
import "./ai-assistant.css";

const API_URL = import.meta.env.VITE_API_URL || "/api";

const SUGGESTIONS = [
  "Summarise today's revenue and active customers",
  "Who has overdue invoices?",
  "Which routers are online?",
  "How many hotspots sessions are active?",
];

export default function AiAssistant({ open, onClose }) {
  const [status, setStatus] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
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
  }, [messages]);

  if (!open) {return null;}

  const send = async (event, preset) => {
    event?.preventDefault?.();
    const text = String(preset || input).trim();
    if (!text || busy) {return;}
    const history = messages.slice(-8).map(({ role, content }) => ({ role, content }));
    setMessages((prev) => [...prev, { role: "user", content: text }]);
    setInput("");
    setBusy(true);
    try {
      const res = await axios.post(`${API_URL}/ai/chat`, { message: text, history });
      setMessages((prev) => [...prev, { role: "assistant", content: res.data.answer }]);
    } catch (error) {
      const message = error.response?.data?.error || "The AI assistant is unavailable.";
      setMessages((prev) => [...prev, { role: "assistant", content: message, error: true }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ai-drawer-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) {onClose();} }}>
      <aside className="ai-drawer" role="dialog" aria-label="AI assistant">
        <header className="ai-drawer-header">
          <div className="ai-drawer-title">
            <Sparkles aria-hidden="true" />
            <div>
              <strong>Billing assistant</strong>
              <span>Read-only answers from live data</span>
            </div>
          </div>
          <button type="button" onClick={onClose} className="ai-drawer-close" aria-label="Close assistant">
            <X aria-hidden="true" />
          </button>
        </header>

        {status && !status.configured && (
          <div className="ai-drawer-notice">
            AI is not configured. Add your credentials under <strong>Integrations → AI Assistant</strong>, then switch it Active.
          </div>
        )}

        <div className="ai-drawer-messages">
          {messages.length === 0 ? (
            <div className="ai-drawer-empty">
              <Bot aria-hidden="true" />
              <p>Ask about customers, revenue, subscriptions or router status.</p>
              <div className="ai-drawer-suggestions">
                {SUGGESTIONS.map((s) => (
                  <button key={s} type="button" onClick={(e) => send(e, s)}>{s}</button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, i) => (
              <div key={`${m.role}-${i}`} className={`ai-message ai-message-${m.role}${m.error ? " ai-message-error" : ""}`}>
                <span className="ai-message-label">{m.role === "user" ? "You" : "Assistant"}</span>
                <p>{m.content}</p>
              </div>
            ))
          )}
          {busy && <div className="ai-message ai-message-assistant"><span className="ai-message-label">Assistant</span><p>Thinking…</p></div>}
          <div ref={bottomRef} />
        </div>

        <form className="ai-drawer-form" onSubmit={send}>
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask about your billing data…"
            aria-label="Message the AI assistant"
            maxLength={2000}
          />
          <button type="submit" disabled={busy || !input.trim()} aria-label="Send message">
            <Send aria-hidden="true" />
          </button>
        </form>
      </aside>
    </div>
  );
}
