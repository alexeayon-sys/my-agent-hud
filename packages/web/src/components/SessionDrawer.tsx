import { useEffect, useRef, useState } from "react";
import type { CommandOutputPayload, SessionSummary, TranscriptMessage } from "@my-agent-hud/shared";
import { api, createClientRequestId } from "../api";

interface Props {
  session: SessionSummary;
  liveOutputs: CommandOutputPayload[];
  onClose: () => void;
}

export function SessionDrawer({ session, liveOutputs, onClose }: Props) {
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [showThinking, setShowThinking] = useState(false);
  const [text, setText] = useState("");
  const [model, setModel] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const loadMessages = async () => {
    try {
      const res = await api.getMessages(session.agent, session.id, 150, false);
      setMessages(res.messages);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load transcript");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLoading(true);
    void loadMessages();
    const timer = window.setInterval(() => {
      void loadMessages();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [session.agent, session.id]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, liveOutputs.length]);

  const pendingRequestRef = useRef<{
    text: string;
    model?: string;
    clientRequestId: string;
  } | null>(null);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedText = text.trim();
    const trimmedModel = model.trim() || undefined;
    if (!trimmedText || sending) return;
    const prev = pendingRequestRef.current;
    const clientRequestId =
      prev && prev.text === trimmedText && prev.model === trimmedModel
        ? prev.clientRequestId
        : createClientRequestId();
    pendingRequestRef.current = { text: trimmedText, model: trimmedModel, clientRequestId };
    setSending(true);
    setError(null);
    try {
      await api.sendMessage(session.agent, session.id, {
        text: trimmedText,
        model: trimmedModel,
        clientRequestId,
      });
      pendingRequestRef.current = null;
      setText("");
      setTimeout(() => void loadMessages(), 800);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Send failed");
    } finally {
      setSending(false);
    }
  };

  const sessionOutputs = liveOutputs.filter((o) => o.sessionId === session.id);

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 3 }}>
              <span className={`agent-tag ${session.agent}`}>{session.agent}</span>
              <span className={`status-dot ${session.state}`} />
              <span className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>
                {session.state}
              </span>
            </div>
            <div style={{ fontWeight: 600, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {session.title}
            </div>
            <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {session.id} {session.cwd ? `· ${session.cwd}` : ""}
            </div>
          </div>

          <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
            <button className="btn" onClick={() => setShowThinking((v) => !v)}>
              {showThinking ? "Hide Thinking" : "Thinking"}
            </button>
            <button className="btn" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        <div className="transcript-list">
          {loading && <div style={{ color: "var(--text-dim)", fontSize: 13 }}>Loading transcript...</div>}
          {!loading && messages.length === 0 && (
            <div style={{ color: "var(--text-dim)", fontSize: 13 }}>No transcript messages recorded yet.</div>
          )}

          {messages.map((m) => (
            <div key={m.id} className={`msg-bubble ${m.role}`}>
              <div className="meta-row" style={{ marginBottom: 4 }}>
                <strong style={{ color: "var(--text)" }}>{m.role.toUpperCase()}</strong>
                {m.model && <span>{m.model}</span>}
                <span>{new Date(m.timestamp).toLocaleTimeString()}</span>
                {m.tokens?.total ? <span>{m.tokens.total.toLocaleString()} tok</span> : null}
              </div>

              {showThinking && m.thinking && (
                <details open style={{ marginBottom: 6, color: "var(--text-dim)", fontSize: 12 }}>
                  <summary style={{ cursor: "pointer" }}>Thinking</summary>
                  <div style={{ marginTop: 4 }}>{m.thinking}</div>
                </details>
              )}

              {m.text && <div>{m.text}</div>}

              {m.toolCalls && m.toolCalls.length > 0 && (
                <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                  {m.toolCalls.map((tc, idx) => (
                    <details key={idx} style={{ fontSize: 11, color: "var(--text-dim)" }}>
                      <summary className="mono" style={{ cursor: "pointer" }}>
                        tool: {tc.name}
                      </summary>
                      {tc.summary && <pre style={{ margin: "4px 0 0", whiteSpace: "pre-wrap" }}>{tc.summary}</pre>}
                    </details>
                  ))}
                </div>
              )}
            </div>
          ))}

          {sessionOutputs.length > 0 && (
            <div className="card" style={{ borderColor: "rgba(56,189,248,0.45)" }}>
              <div className="mono" style={{ fontSize: 11, color: "var(--accent-agy)", marginBottom: 4 }}>
                Live Dispatched Stream
              </div>
              <pre className="mono" style={{ margin: 0, fontSize: 11, whiteSpace: "pre-wrap", maxHeight: 160, overflowY: "auto" }}>
                {sessionOutputs.map((o) => o.chunk).join("")}
              </pre>
            </div>
          )}
          <div ref={endRef} />
        </div>

        <form className="composer" onSubmit={send}>
          {error && <div style={{ color: "#fda4af", fontSize: 12 }}>{error}</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="input mono"
              style={{ maxWidth: 220, fontSize: 12 }}
              placeholder="Model override (optional)"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </div>
          <div className="composer-row">
            <textarea
              className="textarea"
              rows={2}
              placeholder={`Send follow-up prompt to ${session.agent}...`}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  void send(e);
                }
              }}
            />
            <button type="submit" className="btn btn-primary" disabled={sending || !text.trim()}>
              {sending ? "Sending..." : "Send"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
