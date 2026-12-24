import { useEffect, useState } from "react";
import { useStore } from "../store.js";

const SHOWN_MS = 8_000;

/** Offers to bring back a closed panel. It stays in the "Panels" menu after this is gone. */
export function UndoToast() {
  const undo = useStore((state) => state.undo);
  const [hidden, setHidden] = useState<typeof undo>();
  const [held, setHeld] = useState(false);
  const shown = undo && undo !== hidden;

  useEffect(() => {
    if (!undo || held) return;
    const timer = setTimeout(() => setHidden(undo), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [undo, held]);

  return (
    <div role="status">
      {shown && (
        // biome-ignore lint/a11y/noStaticElementInteractions: only keeps it from disappearing
        <div
          className="toast"
          onPointerEnter={() => setHeld(true)}
          onPointerLeave={() => setHeld(false)}
          onFocus={() => setHeld(true)}
          onBlur={() => setHeld(false)}
        >
          {undo.text}
          <button
            type="button"
            className="link"
            onClick={() => {
              setHeld(false);
              undo.restore();
            }}
          >
            Undo
          </button>
        </div>
      )}
    </div>
  );
}
