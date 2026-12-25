import evals from "../../docs/evals.png?w=1920&format=webp&quality=80";
import chat from "../../docs/interface.png?w=1920&format=webp&quality=80";
import models from "../../docs/models.png?w=1920&format=webp&quality=80";
import watch from "../../docs/watch.png?w=1920&format=webp&quality=80";

const find = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function element(tag: string, text: string, className = ""): HTMLElement {
  const created = document.createElement(tag);
  created.textContent = text;
  created.className = className;
  return created;
}

// The interface

const SCREENS = {
  chat: {
    image: chat,
    text: "Give a goal, approve the plan and follow both agents, with every file they touch and every token they use.",
  },
  watch: {
    image: watch,
    text: "One card for each task, from the first edit to ready, above a live view of the agents at work.",
  },
  models: {
    image: models,
    text: "Drag a model onto a role: one that plans, agents that build, and someone who reviews.",
  },
  evals: {
    image: evals,
    text: "Let several line-ups solve commits from your own history again. The tests of the real commit decide.",
  },
};
type Screen = keyof typeof SCREENS;

const tabs = [...document.querySelectorAll<HTMLButtonElement>("[role=tab]")];

function show(tab: HTMLButtonElement) {
  const { image, text } = SCREENS[tab.id.replace("tab-", "") as Screen];
  for (const each of tabs) {
    each.setAttribute("aria-selected", String(each === tab));
    each.tabIndex = each === tab ? 0 : -1;
  }
  const picture = find<HTMLImageElement>("shot");
  if (picture.getAttribute("src") !== image) picture.src = image;
  picture.alt = `Dichestra in the browser: ${tab.textContent}`;
  find("caption").textContent = text;
  find("screen").setAttribute("aria-labelledby", tab.id);
}

tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => show(tab));
  tab.addEventListener("keydown", ({ key }) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[key];
    const next = step && tabs.at((i + step) % tabs.length);
    if (!next) return;
    next.focus();
    show(next);
  });
});
show(tabs[0] as HTMLButtonElement);

// The replay. The same run as in docs/trace.png.

const LENGTH = 139;
const WORK = [
  {
    name: "Claude Code",
    pieces: [
      { by: "claude", from: 0, to: 58 },
      { by: "claude", from: 112, to: 127 },
    ],
  },
  {
    name: "Codex",
    pieces: [
      { by: "codex", from: 0, to: 72 },
      { by: "codex", from: 83, to: 112 },
    ],
  },
  {
    name: "Tests",
    pieces: [
      { by: "check", from: 72, to: 83 },
      { by: "check", from: 127, to: 138 },
    ],
  },
];
const EVENTS: [from: number, text: string][] = [
  [0, "Claude Code starts on the validation. Codex starts on tests for the edge cases."],
  [22, "Claude Code writes src/signup/schema.ts, with all rules in one place."],
  [38, "Codex runs its new tests on the old code. A password of 73 bytes gets through."],
  [58, "Claude Code is done. The route now rejects bad input and says which field is wrong."],
  [72, "npm test runs on Claude Code’s commit, in a container."],
  [83, "The tests passed. Now Codex reads the change."],
  [
    100,
    "Codex blocks the merge: a password of 73 or more bytes passes, but bcrypt ignores everything after byte 72.",
  ],
  [112, "The finding goes back to Claude Code, which corrects the schema."],
  [127, "The corrected commit is tested again, from the start."],
  [138, "The tests passed."],
];

const time = find<HTMLInputElement>("time");
const bars = WORK.flatMap(({ name, pieces }) => {
  const lane = element("div", "", "lane");
  lane.dataset.name = name;
  find("lanes").append(lane);
  return pieces.map(({ by, from, to }) => {
    const bar = element("span", "", `by-${by}`);
    bar.style.left = `${(from / LENGTH) * 100}%`;
    bar.style.width = `${((to - from) / LENGTH) * 100}%`;
    lane.append(bar);
    return { bar, from };
  });
});

function seek() {
  const second = Number(time.value);
  const clock = `${Math.floor(second / 60)}:${String(second % 60).padStart(2, "0")}`;
  const event = EVENTS.findLast(([from]) => from <= second)?.[1] ?? "";
  for (const { bar, from } of bars) bar.classList.toggle("later", from > second);
  find("clock").textContent = clock;
  find("event").textContent = event;
  time.setAttribute("aria-valuetext", `${clock}. ${event}`);
}
time.addEventListener("input", seek);
seek();

// The audit

const operator = find<HTMLButtonElement>("operator");
const tests = [
  { total: 40, expected: 40 },
  { total: 150, expected: 135 },
];
let broken = false;

function pay(total: number): number {
  return (broken ? total > 100 : total >= 100) ? total * 0.9 : total;
}

function run() {
  const failed = tests.filter(({ total, expected }) => pay(total) !== expected).length;
  operator.textContent = broken ? ">" : ">=";
  operator.toggleAttribute("data-broken", broken);
  operator.ariaLabel = broken ? "Change > back to >=" : "Change >= to >";
  find("results").replaceChildren(
    ...tests.map(({ total, expected }) => {
      const passed = pay(total) === expected;
      const row = element("li", "", passed ? "" : "failed");
      row.append(
        element("code", `pay(${total}) == ${expected}`),
        element("b", passed ? "Passed" : "Failed"),
      );
      return row;
    }),
  );
  const verdict = find("verdict");
  verdict.className = broken && !failed ? "gap" : "";
  if (!broken)
    verdict.textContent = "The code is right, and the tests pass. Click the operator to break it.";
  else if (failed)
    verdict.textContent = "Caught. This test proves its worth, so it would be accepted.";
  else
    verdict.textContent = "Now 100 gets no discount, and every test still passes. That is a gap.";
}

operator.addEventListener("click", () => {
  broken = !broken;
  run();
});
const more = find<HTMLButtonElement>("add-test");
more.addEventListener("click", () => {
  if (tests.length === 2) tests.push({ total: 100, expected: 90 });
  else tests.pop();
  more.textContent = tests.length === 2 ? "Add a test at exactly 100" : "Remove that test";
  run();
});
run();

// Setup

const copy = find<HTMLButtonElement>("copy");
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(find("commands").textContent ?? "");
    copy.textContent = "Copied";
  } catch {
    getSelection()?.selectAllChildren(find("commands"));
    copy.textContent = "Selected, now press copy";
  }
  setTimeout(() => {
    copy.textContent = "Copy";
  }, 2_000);
});
