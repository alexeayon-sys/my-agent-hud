import { useRef, useState } from "react";
import type { AgentKind } from "@my-agent-hud/shared";
import { api, createClientRequestId } from "../api";
import { useT } from "../i18n";

interface Props {
  onClose: () => void;
  onStarted: (agent: AgentKind, sessionId?: string) => void;
}

export function NewSessionModal({ onClose, onStarted }: Props) {
  const { t } = useT();
  const [agent, setAgent] = useState<AgentKind>("codex");
  const [title, setTitle] = useState("");
  const [cwd, setCwd] = useState("");
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pendingRequestRef = useRef<{
    agent: AgentKind;
    title?: string;
    cwd?: string;
    model?: string;
    prompt: string;
    clientRequestId: string;
  } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt || busy) return;
    const payload = {
      agent,
      title: title.trim() || undefined,
      cwd: cwd.trim() || undefined,
      model: model.trim() || undefined,
      prompt: trimmedPrompt,
    };
    const prev = pendingRequestRef.current;
    const clientRequestId =
      prev &&
      prev.agent === payload.agent &&
      prev.title === payload.title &&
      prev.cwd === payload.cwd &&
      prev.model === payload.model &&
      prev.prompt === payload.prompt
        ? prev.clientRequestId
        : createClientRequestId();
    pendingRequestRef.current = { ...payload, clientRequestId };
    setBusy(true);
    setError(null);
    try {
      const res = await api.startSession({
        ...payload,
        clientRequestId,
      });
      pendingRequestRef.current = null;
      onStarted(agent, res.sessionId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("newSession.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <div className="card-head">
          <strong style={{ fontSize: 15 }}>{t("newSession.title")}</strong>
          <button type="button" className="btn" onClick={onClose}>
            {t("newSession.cancel")}
          </button>
        </div>

        <div className="form-grid">
          <div>
            <label className="field-label">{t("newSession.agent")}</label>
            <select className="select" value={agent} onChange={(e) => setAgent(e.target.value as AgentKind)}>
              <option value="codex">OpenAI Codex</option>
              <option value="antigravity">Google Antigravity</option>
            </select>
          </div>

          <div>
            <label className="field-label">{t("newSession.titleLabel")}</label>
            <input
              className="input"
              placeholder={t("newSession.titlePlaceholder")}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div>
            <label className="field-label">{t("newSession.cwdLabel")}</label>
            <input
              className="input mono"
              placeholder="C:\Projects\example"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
            />
          </div>

          <div>
            <label className="field-label">{t("newSession.modelLabel")}</label>
            <input
              className="input mono"
              placeholder={
                agent === "antigravity"
                  ? t("newSession.modelPlaceholderAgy")
                  : t("newSession.modelPlaceholderCodex")
              }
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </div>

          <div>
            <label className="field-label">{t("newSession.promptLabel")}</label>
            <textarea
              className="textarea"
              rows={4}
              required
              placeholder={t("newSession.promptPlaceholder")}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>

          {error && <div style={{ color: "#fda4af", fontSize: 12 }}>{error}</div>}

          <button type="submit" className="btn btn-primary" disabled={busy || !prompt.trim()}>
            {busy ? t("newSession.dispatching") : t("newSession.launch")}
          </button>
        </div>
      </form>
    </div>
  );
}
