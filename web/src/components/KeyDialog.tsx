/** The Anthropic key dialog. It says where the key goes, saves it with a model choice, and removes it. */
import { useEffect, useRef, useState } from "react";
import { KeyRound, X } from "lucide-react";
import { KeySchema, MODEL_LABELS, ModelSchema, type AgentSettings, type ModelId } from "../agent/key";

interface Props {
  readonly open: boolean;
  /** `needed`: Run sent a sentence to Claude with no key set, so the dialog says why it opened. */
  readonly reason: "settings" | "needed";
  readonly settings: AgentSettings;
  readonly onSave: (key: string, model: ModelId) => void;
  readonly onRemove: () => void;
  readonly onClose: () => void;
}

export function KeyDialog({ open, reason, settings, onSave, onRemove, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState("");
  const [model, setModel] = useState<ModelId>(settings.model);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setDraft("");
      setModel(settings.model);
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open, settings.model]);

  const typed = KeySchema.safeParse(draft);
  const key = draft.trim() === "" ? settings.key : typed.success ? typed.data : null;
  const invalid = draft.trim() !== "" && !typed.success;

  return (
    <dialog ref={ref} className="keydialog" aria-labelledby="keydialog-title" onClose={onClose}>
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (key !== null) onSave(key, model);
        }}
      >
        <div className="kd-head">
          <h2 id="keydialog-title"><KeyRound size={16} aria-hidden="true" />{reason === "needed" ? "Let Claude write this one" : "Your Anthropic key"}</h2>
          <button type="button" className="kd-x" aria-label="Close" onClick={onClose}><X size={16} /></button>
        </div>
        {reason === "needed" && (
          <p className="kd-lede">The parser can't read all of this idea. With your Anthropic key, Claude writes it as a small program, and the same engine tests it on the same prices.</p>
        )}
        <p className="kd-trust">
          Your key stays in this browser. This page sends it only to api.anthropic.com, and only when Claude writes a strategy. GeckoStrategy's server never sees it. Anthropic bills your account for each strategy Claude writes.
        </p>
        <label className="kd-field">
          <span>Anthropic API key</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={settings.key ? `Saved: sk-ant-…${settings.key.slice(-4)}. Paste a new key to replace it.` : "sk-ant-…"}
            value={draft}
            aria-invalid={invalid}
            onChange={(e) => setDraft(e.target.value)}
          />
          {invalid && <small className="kd-err">Anthropic keys start with sk-ant-. Check that the whole key was pasted.</small>}
          {!settings.key && <small>Create one in the <a href="https://platform.claude.com/" target="_blank" rel="noreferrer">Claude Console</a>.</small>}
        </label>
        <label className="kd-field">
          <span>Model</span>
          <select
            value={model}
            onChange={(e) => {
              const picked = ModelSchema.safeParse(e.target.value);
              if (picked.success) setModel(picked.data);
            }}
          >
            {ModelSchema.options.map((id) => (<option key={id} value={id}>{MODEL_LABELS[id]}</option>))}
          </select>
        </label>
        <div className="kd-actions">
          {settings.key && <button type="button" className="btn danger" onClick={onRemove}>Remove key</button>}
          <span className="kd-spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={key === null}>{reason === "needed" ? "Save and write" : "Save"}</button>
        </div>
      </form>
    </dialog>
  );
}
