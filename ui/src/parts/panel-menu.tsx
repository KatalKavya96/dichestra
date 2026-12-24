import { useRef, useState } from "react";
import {
  actOnPanel,
  changeLayout,
  currentPanel,
  focusPanel,
  PANEL_ACTIONS,
  type PanelAction,
  showPanel,
} from "../dock.js";
import { FIXED_PANELS, type FixedPanel, LAYOUTS, type Layout } from "../layouts.js";
import { useStore } from "../store.js";

/**
 * Buttons in a popover, not a select. In a closed select, an arrow key already picks the
 * next option, so on most systems the keyboard would never get past the first one.
 */
export function PanelMenu() {
  const menu = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<string>();
  const undo = useStore((state) => state.undo);

  const group = <T extends string>(
    name: string,
    items: Record<T, string>,
    act: (id: T) => void,
  ) => (
    <fieldset>
      <legend>{name}</legend>
      {(Object.entries(items) as [T, string][]).map(([id, label]) => (
        <button key={id} type="button" className="menu-item" onClick={() => choose(() => act(id))}>
          {label}
        </button>
      ))}
    </fieldset>
  );
  const choose = (act: () => void) => {
    menu.current?.hidePopover();
    act();
    focusPanel();
  };

  return (
    <>
      <button type="button" popoverTarget="panel-menu">
        Panels
      </button>
      <div
        id="panel-menu"
        popover="auto"
        ref={menu}
        className="menu"
        onToggle={() => setCurrent(currentPanel())}
      >
        {group<Layout>("Layout", LAYOUTS, changeLayout)}
        {group<FixedPanel>("Show", FIXED_PANELS, showPanel)}
        {current && group<PanelAction>(`“${current}” panel`, PANEL_ACTIONS, actOnPanel)}
        {undo && (
          <button type="button" className="menu-item" onClick={() => choose(undo.restore)}>
            Undo: {undo.text}
          </button>
        )}
        <p className="quiet">F6 goes to the next panel. Delete closes it.</p>
      </div>
    </>
  );
}
