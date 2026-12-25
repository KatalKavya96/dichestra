import "./demos";
import { clamp } from "./motion";
import type { BlockScene } from "./scene";

const find = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = find<HTMLCanvasElement>("block");
const button = find<HTMLButtonElement>("merge");
const stops = [...document.querySelectorAll<HTMLElement>("[data-stop]")];
const calm = matchMedia("(prefers-reduced-motion: reduce)");

/** Seconds that the balls take from the last pin into your branch. */
const RELEASE = 1.9;

let centers: number[] = [];
const goal = { chapter: -1, released: 0, x: 0, y: 0 };
const now = { ...goal };

function measure() {
  centers = stops.map((stop) => {
    const { top, height } = stop.getBoundingClientRect();
    return top + scrollY + height / 2;
  });
}

/** Which chapter is in the middle of the screen: -1 at the title, then 0 to 6, with all between. */
function chapterAt(middle: number): number {
  const next = centers.findIndex((center) => center > middle);
  if (next === 0) return -1;
  if (next === -1) return centers.length - 2;
  const start = centers[next - 1] as number;
  return next - 2 + clamp((middle - start) / ((centers[next] as number) - start));
}

/** Lets the text next to the block come and go with it. Its own chapter is always readable. */
function show(chapter: number) {
  const root = document.documentElement.style;
  root.setProperty("--shade", String(clamp((chapter + 0.75) * 2)));
  stops.forEach((stop, i) => {
    const content = stop.firstElementChild as HTMLElement;
    const away = Math.abs(goal.chapter - (i - 1));
    if (i > 0) content.style.opacity = calm.matches ? "" : String(clamp(1.75 - away * 2.5));
  });
}

function release(yes: boolean) {
  goal.released = yes ? 1 : 0;
  button.textContent = yes ? "Put them back" : "Merge into my branch";
  find("merged").textContent = yes ? "Both changes are on your branch." : "";
}
button.addEventListener("click", () => release(!goal.released));

function start(scene: BlockScene) {
  let last = 0;
  let waiting = false;
  let visible = true;

  const frame = (time: number) => {
    waiting = false;
    const seconds = Math.min(0.05, (time - last) / 1000 || 0.016);
    last = time;
    const follow = calm.matches ? 1 : 1 - Math.exp(-seconds * 7);
    now.chapter += (goal.chapter - now.chapter) * follow;
    now.x += (goal.x - now.x) * follow * 0.5;
    now.y += (goal.y - now.y) * follow * 0.5;
    const step = calm.matches ? 1 : seconds / RELEASE;
    now.released += clamp(goal.released - now.released, -step * 2, step);
    show(now.chapter);
    scene.draw({
      // Without motion, each chapter is one still picture.
      chapter: calm.matches ? Math.round(now.chapter) : now.chapter,
      released: now.released,
      pointer: [now.x, now.y],
    });
    document.documentElement.classList.add("live");
    const rest =
      Math.abs(goal.chapter - now.chapter) +
      Math.abs(goal.released - now.released) +
      Math.abs(goal.x - now.x) +
      Math.abs(goal.y - now.y);
    if (rest > 0.002) request();
  };
  /** Draws only when something has changed, so the page costs nothing while it is being read. */
  const request = () => {
    if (waiting || !visible) return;
    waiting = true;
    requestAnimationFrame(frame);
  };

  const scrolled = () => {
    goal.chapter = chapterAt(scrollY + innerHeight / 2);
    // Further up, the merge has not happened yet.
    if (goal.released && goal.chapter < 5) release(false);
    request();
  };
  const resized = () => {
    measure();
    scene.resize(canvas.clientWidth, canvas.clientHeight);
    scrolled();
  };
  new ResizeObserver(resized).observe(canvas);
  document.fonts.ready.then(resized);
  addEventListener("scroll", scrolled, { passive: true });
  addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType !== "mouse" || calm.matches) return;
      goal.x = (event.clientX / innerWidth) * 2 - 1;
      goal.y = (event.clientY / innerHeight) * 2 - 1;
      request();
    },
    { passive: true },
  );
  new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? true;
    request();
  }).observe(canvas);
  button.addEventListener("click", request);
  resized();
  now.chapter = goal.chapter;
}

// The text is there first. Without WebGL, the picture of the block stays.
import("./scene")
  .then(({ BlockScene }) => start(new BlockScene(canvas)))
  .catch((error: unknown) => console.warn("The block is shown as a picture", error));
