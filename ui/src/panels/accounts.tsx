import { useEffect, useId, useState } from "react";
import type { Account, Figure } from "../../../src/usage/accounts.js";
import type { AccountAnswer } from "../../../src/usage/reader.js";
import { api } from "../api.js";
import { useStore } from "../store.js";

const REFRESH_MS = 5 * 60_000;

type Listed = Pick<Account, "id" | "name" | "page">;

/** What each vendor says about the user's account, in its own terms and never added up. */
export function AccountsPanel() {
  const [accounts, setAccounts] = useState<Listed[]>([]);
  const [selected, setSelected] = useState(0);
  const panelId = useId();
  useEffect(() => {
    api.accounts().then(setAccounts, () => {}); // a lost connection is shown at the top
  }, []);
  const account = accounts[selected];
  if (!account) return null;

  const move = (step: number, tabs: HTMLElement) => {
    const next = (selected + step + accounts.length) % accounts.length;
    setSelected(next);
    (tabs.children[next] as HTMLElement).focus();
  };
  return (
    <div className="accounts">
      <div
        className="account-tabs"
        role="tablist"
        aria-label="Vendors"
        onKeyDown={({ key, currentTarget }) => {
          if (key === "ArrowRight") move(1, currentTarget);
          if (key === "ArrowLeft") move(-1, currentTarget);
        }}
      >
        {accounts.map(({ id, name }, index) => (
          <button
            key={id}
            type="button"
            role="tab"
            className="account-tab"
            aria-selected={index === selected}
            aria-controls={panelId}
            tabIndex={index === selected ? 0 : -1}
            onClick={() => setSelected(index)}
          >
            {name}
          </button>
        ))}
      </div>
      <div id={panelId} role="tabpanel" aria-label={account.name}>
        <AccountView key={account.id} account={account} />
      </div>
    </div>
  );
}

function AccountView({ account: { id, name, page } }: { account: Listed }) {
  const [answer, setAnswer] = useState<AccountAnswer>();
  // The numbers change when agents work, so a new status is a good moment to look again.
  const status = useStore(({ live }) => live.byId[live.order.at(-1) ?? ""]?.status);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the status is only a trigger
  useEffect(() => {
    let current = true;
    const load = () =>
      api.account(id).then(
        (news) => current && setAnswer(news),
        () => {},
      );
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [id, status]);

  return (
    <div className="account">
      {!answer && <p className="quiet">Asking {name}…</p>}
      {answer && "missing" in answer && <p>{answer.missing}.</p>}
      {answer && "figures" in answer && (
        <>
          {answer.figures.length === 0 && <p>{name} reports no numbers for this account.</p>}
          {answer.figures.map((figure) => (
            <FigureView key={figure.name} figure={figure} />
          ))}
          <p className="quiet">
            According to {name}, as of {when(answer.asOf)}. This covers your whole account, also
            what you do outside Dichestra.
          </p>
        </>
      )}
      {page && (
        <p>
          <a href={page} target="_blank" rel="noreferrer">
            Open the usage page of {name}
          </a>
        </p>
      )}
    </div>
  );
}

function FigureView({ figure }: { figure: Figure }) {
  if ("amount" in figure) {
    const { name, amount, currency } = figure;
    return (
      <div className="figure">
        <span>{name}</span>
        <strong>{amount.toLocaleString(undefined, { style: "currency", currency })}</strong>
      </div>
    );
  }
  const { name, usedPercent, resetsAt } = figure;
  // The report can be older than the reset, and then its percentage is history.
  const over = resetsAt !== null && Date.parse(resetsAt) < Date.now();
  return (
    <div className="figure">
      <span>{name}</span>
      <strong>{over ? "unknown" : `${Math.round(usedPercent)}% used`}</strong>
      {!over && <meter aria-label={name} min={0} max={100} high={80} value={usedPercent} />}
      {resetsAt && (
        <small>
          {over ? `Started again from zero ${when(resetsAt)}` : `Resets ${when(resetsAt)}`}
        </small>
      )}
    </div>
  );
}

function when(iso: string): string {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return today
    ? `today at ${date.toLocaleTimeString(undefined, { timeStyle: "short" })}`
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
