import { useState } from "react";
import type { NewProvider } from "../../../src/team/provider-store.js";
import { api } from "../api.js";
import { useStore } from "../store.js";

const EMPTY: NewProvider = { name: "", protocol: "openai", baseURL: "", keyVariable: "" };

/** A new vendor is a few values, because most of them copy one of two protocols. */
export function AddProvider() {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [added, setAdded] = useState("");

  const set = (change: Partial<NewProvider>) => {
    setValues((current) => ({ ...current, ...change }));
    setProblem("");
    setAdded("");
  };
  const add = async (untested: boolean) => {
    setBusy(true);
    setProblem("");
    try {
      const { keyVariable, ...rest } = values;
      const provider = keyVariable ? { ...rest, keyVariable } : rest;
      useStore.setState({ team: await api.addProvider(provider, untested) });
      setAdded(values.name);
      setValues(EMPTY);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
    setBusy(false);
  };

  return (
    <details className="provider" onToggle={({ currentTarget }) => setOpen(currentTarget.open)}>
      <summary>
        <span className="task-title">Add a provider</span>
      </summary>
      {open && (
        <form
          className="provider-body"
          onSubmit={(event) => {
            event.preventDefault();
            void add(false);
          }}
        >
          <label>
            Name
            <input
              required
              maxLength={40}
              placeholder="Ollama"
              value={values.name}
              onChange={({ target }) => set({ name: target.value })}
            />
          </label>
          <label>
            Address of its API
            <input
              required
              type="url"
              placeholder="http://localhost:11434/v1"
              value={values.baseURL}
              onChange={({ target }) => set({ baseURL: target.value })}
            />
          </label>
          <label>
            It speaks the protocol of
            <select
              value={values.protocol}
              onChange={({ target }) => set({ protocol: target.value as NewProvider["protocol"] })}
            >
              <option value="openai">OpenAI (Chat Completions)</option>
              <option value="anthropic">Anthropic (Messages)</option>
            </select>
          </label>
          <label>
            Environment variable with the key
            <input
              placeholder="EXAMPLE_API_KEY"
              autoComplete="off"
              spellCheck={false}
              value={values.keyVariable}
              onChange={({ target }) => set({ keyVariable: target.value })}
            />
            <small>
              Only the name, never the key. Leave it empty if there is no key. Dichestra reads the
              variable when it starts.
            </small>
          </label>
          {problem && (
            <p className="problem small" role="alert">
              {problem}
            </p>
          )}
          <div className="actions">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "Asking for its models…" : "Connect and add"}
            </button>
            {problem && !busy && (
              <button type="button" onClick={() => add(true)}>
                Add it anyway
              </button>
            )}
          </div>
          {added && (
            <p className="quiet" role="status">
              {added} is in the list above.
            </p>
          )}
        </form>
      )}
    </details>
  );
}
