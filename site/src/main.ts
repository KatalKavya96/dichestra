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

const view = document.querySelector(".view") as HTMLElement;
const captions = stops.slice(1).map((stop) => stop.firstElementChild as HTMLElement);
const written = new Map<HTMLElement, string>();

/** Writes a style only if it changed. Writing the same value again still costs the browser time. */
function write(element: HTMLElement, name: string, value: number) {
  const text = value.toFixed(2);
  if (written.get(element) === text) return;
  written.set(element, text);
  element.style.setProperty(name, text);
}

/** Lets the text next to the block come and go with it. Its own chapter is always readable. */
function show(chapter: number) {
  write(view, "--shade", clamp((chapter + 0.75) * 2));
  captions.forEach((caption, i) => {
    const away = Math.abs(goal.chapter - i);
    write(caption, "opacity", calm.matches ? 1 : clamp(1.75 - away * 2.5));
  });
}

function release(yes: boolean) {
  goal.released = yes ? 1 : 0;
  button.textContent = yes ? "Put them back" : "Merge into my branch";
  find("merged").textContent = yes ? "Both changes are on your branch." : "";
}
button.addEventListener("click", () => release(!goal.released));

/** As many pixels as the screen has, but not more than anyone would notice. */
const finest = () => Math.min(devicePixelRatio, 2);
/** A frame that takes longer than this, in milliseconds, is one that people see as a stutter. */
const SLOW = 22;

function start(scene: BlockScene) {
  /** How sharp the block is while it moves. It drops on slow machines. At rest it is always sharp. */
  let moving = finest();
  let drawn = 0;
  let slow = 0;
  let continues = false;
  let settle = 0;

  const sharpen = (sharpness: number) => {
    if (sharpness === drawn) return;
    drawn = sharpness;
    scene.resize(canvas.clientWidth, canvas.clientHeight, sharpness);
  };
  let last = 0;
  let waiting = false;
  let resting = true;
  let visible = true;

  const frame = (time: number) => {
    waiting = false;
    sharpen(resting ? finest() : moving);
    resting = false;
    const passed = time - last;
    // After a pause, the time since the last frame says nothing about speed.
    const seconds = continues ? Math.min(0.1, passed / 1000) : 0.016;
    // A gap of a second is a hidden tab.
    if (continues && passed < 1000) {
      slow = passed > SLOW ? slow + Math.min(3, passed / SLOW) : Math.max(0, slow - 1);
    }
    last = time;
    if (slow > 6 && moving > 1) {
      moving = Math.max(1, moving * 0.7);
      slow = 0;
    }
    const follow = calm.matches ? 1 : 1 - Math.exp(-seconds * 11);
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
    continues = rest > 0.003;
    if (continues) request();
    else if (drawn < finest()) settle = window.setTimeout(request, 160, true);
  };
  /** Draws only when something has changed, so the page costs nothing while it is being read. */
  const request = (atRest = false) => {
    clearTimeout(settle);
    if (waiting || !visible) return;
    waiting = true;
    resting = atRest === true;
    requestAnimationFrame(frame);
  };

  const scrolled = () => {
    goal.chapter = chapterAt(scrollY + innerHeight / 2);
    // Further up, the merge has not happened yet.
    if (goal.released && goal.chapter < 5) release(false);
    request();
  };
  let size = "";
  const resized = () => {
    measure();
    const current = `${canvas.clientWidth} ${canvas.clientHeight}`;
    if (current !== size) drawn = 0;
    size = current;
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
  button.addEventListener("click", () => request());
  resized();
  now.chapter = goal.chapter;
}

// The text is there first. Without WebGL, the picture of the block stays.
import("./scene")
  .then(async ({ BlockScene }) => {
    const scene = new BlockScene(canvas);
    await scene.ready({ chapter: -1, released: 0, pointer: [0, 0] });
    start(scene);
  })
  .catch((error: unknown) => console.warn("The block is shown as a picture", error));
