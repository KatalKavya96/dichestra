import { BRANCH, GOAL, LANES, type Point } from "./track.js";

/** The chapters of the story, in order. The block's whole state follows from the position in it. */
export const CHAPTERS = ["goal", "lanes", "memory", "check", "review", "merge", "branch"] as const;

export const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
export const ease = (value: number) => {
  const t = clamp(value);
  return t * t * (3 - 2 * t);
};

/** Values at given positions, with a soft start and end between each two. */
export type Keys<T> = readonly (readonly [at: number, value: T])[];

export function between<T>(keys: Keys<T>, at: number): { from: T; to: T; t: number } {
  const next = keys.findIndex(([key]) => key > at);
  const last = keys.length - 1;
  const [end, to] = keys[next === -1 ? last : next] as readonly [number, T];
  const [start, from] = keys[next === -1 ? last : Math.max(0, next - 1)] as readonly [number, T];
  return { from, to, t: end === start ? 0 : ease((at - start) / (end - start)) };
}

const along = (keys: Keys<number>, at: number) => {
  const { from, to, t } = between(keys, at);
  return from + (to - from) * t;
};

class Lane {
  readonly #points: readonly Point[];
  readonly #lengths = [0];

  constructor(points: readonly Point[]) {
    this.#points = points;
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1] as Point;
      const [bx, by] = points[i] as Point;
      this.#lengths.push((this.#lengths.at(-1) as number) + Math.hypot(bx - ax, by - ay));
    }
  }

  get length() {
    return this.#lengths.at(-1) as number;
  }

  at(distance: number): Point {
    const found = this.#lengths.findIndex((length) => length >= distance);
    const i = Math.max(1, found === -1 ? this.#points.length - 1 : found);
    const start = this.#lengths[i - 1] as number;
    const t = clamp((distance - start) / ((this.#lengths[i] as number) - start || 1));
    const [ax, ay] = this.#points[i - 1] as Point;
    const [bx, by] = this.#points[i] as Point;
    return [ax + (bx - ax) * t, ay + (by - ay) * t];
  }

  /** How far along the lane its closest point to `target` is. */
  near([x, y]: Point): number {
    let best = 0;
    let least = Number.POSITIVE_INFINITY;
    for (let i = 1; i < this.#points.length; i++) {
      const [ax, ay] = this.#points[i - 1] as Point;
      const [bx, by] = this.#points[i] as Point;
      const [dx, dy] = [bx - ax, by - ay];
      const t = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1));
      const gap = Math.hypot(ax + dx * t - x, ay + dy * t - y);
      if (gap < least) {
        least = gap;
        best = (this.#lengths[i - 1] as number) + t * Math.hypot(dx, dy);
      }
    }
    return best;
  }
}

export const PINS = {
  goal: [-7.08, GOAL.at[1]],
  claude: [4.3, 5.2],
  codex: [4.3, 3],
  branch: [-6.78, BRANCH.at[1]],
} satisfies Record<string, Point>;

export type PinName = keyof typeof PINS;

interface Route {
  lane: Lane;
  keys: Keys<number>;
  /** Where it lies in the first and the last bowl, from their centers. */
  rest: readonly [Point, Point];
  /** When its way into the last bowl starts and ends, once you have said yes. */
  release: Point;
}

function route(points: readonly Point[], stops: Keys<Point>, rest: Route["rest"], release: Point) {
  const lane = new Lane(points);
  return { lane, rest, release, keys: stops.map(([at, stop]) => [at, lane.near(stop)] as const) };
}

const ROUTES = {
  claude: route(
    LANES.claude,
    [
      [0.2, GOAL.at],
      [1, [-1.7, 5.2]],
      [2, [0.9, 5.2]],
      [2.6, [3.8, 5.2]],
      [2.82, [3.8, 5.2]],
      [3, [4.9, 5.2]],
      [3.75, [4.1, -3.4]],
      [4.1, [4.1, -3.4]],
      [4.7, [-1.2, -1.2]],
      [5.15, [-1.2, -1.2]],
      [5.8, [-5.42, -2.3]],
    ],
    [
      [0.42, 0.1],
      [0.28, -0.1],
    ],
    [0.25, 1],
  ),
  codex: route(
    LANES.codex,
    [
      [0.3, GOAL.at],
      [1, [-3.1, 3]],
      [2, [0.5, 3]],
      [2.7, [3.8, 3]],
      [3.15, [3.8, 3]],
      [3.75, [4.6, -1.2]],
      [4, [1.7, -2.9]],
      [4.5, [-1.2, -3.4]],
      [5, [-4.3, -2.3]],
      [5.7, [-6.28, -2.3]],
    ],
    [
      [-0.46, -0.1],
      [-0.62, 0.1],
    ],
    [0.1, 0.85],
  ),
} satisfies Record<string, Route>;

export type Agent = keyof typeof ROUTES;

/** Where an agent's ball is. `released` goes from 0 to 1 after you said yes at the last pin. */
export function ballAt(agent: Agent, chapter: number, released: number): Point {
  const { lane, keys, rest, release }: Route = ROUTES[agent];
  const held = along(keys, chapter);
  const [start, end] = release;
  const distance = held + (lane.length - held) * ease((released - start) / (end - start));
  const [x, y] = lane.at(distance);
  const [first, last] = rest;
  const early = 1 - ease(distance / 1.6);
  const late = ease((distance - lane.length + 1.2) / 1.2);
  return [x + first[0] * early + last[0] * late, y + first[1] * early + last[1] * late];
}

/** How far a pin has sunk into the block, from 0 to 1. */
export function pinAt(name: PinName, chapter: number, released: number): number {
  if (name === "branch") return ease(released / 0.15);
  const opens = { goal: 0.05, claude: 2.68, codex: 3.02 }[name];
  return ease((chapter - opens) / 0.14);
}
