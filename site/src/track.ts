/**
 * The channels in the block, in its own units: x to the right, y away from the viewer.
 * Both the script that carves the block and the balls that roll through it read this.
 */
export type Point = readonly [x: number, y: number];

export const SLAB = { left: -10.9, right: 11.4, front: -4.9, back: 6.7, corner: 1.5 };
export const CHANNEL_WIDTH = 0.92;
export const BRIDGE_WIDTH = 0.3;
export const BALL = 0.4;

export const GOAL = { at: [-8.6, 4.1] as Point, radius: 1.25 };
export const BRANCH = { at: [-8.6, -2.3] as Point, radius: 1.25 };
/** The three narrow channels between the lanes: task board, facts and messages. */
export const BRIDGES = [-0.4, 0.7, 1.8];

const FAR = 5.2;
const NEAR = 3;
const TURN: Point = [6, 0.9];

/** An S-shaped piece from one point to another that starts and ends level. */
function bend([x1, y1]: Point, [x2, y2]: Point): Point[] {
  const middle = (x1 + x2) / 2;
  return Array.from({ length: 33 }, (_, i) => {
    const t = i / 32;
    const u = 1 - t;
    const x = u ** 3 * x1 + 3 * u * t * middle + t ** 3 * x2;
    return [x, (u ** 3 + 3 * u * u * t) * y1 + (3 * u * t * t + t ** 3) * y2] as const;
  });
}

/** Half a circle around the right end of the block. */
function turn(radius: number): Point[] {
  return Array.from({ length: 65 }, (_, i) => {
    const angle = Math.PI / 2 - (Math.PI * i) / 64;
    return [TURN[0] + radius * Math.cos(angle), TURN[1] + radius * Math.sin(angle)] as const;
  });
}

/** From the goal to your branch. The lanes swap sides on the way, where each reviews the other. */
function lane(y: number): Point[] {
  const radius = y - TURN[1];
  const after = TURN[1] - radius;
  const swapped = TURN[1] - (FAR + NEAR - y - TURN[1]);
  return [
    GOAL.at,
    ...bend([-6.8, GOAL.at[1]], [-4.4, y]),
    ...turn(radius),
    ...bend([4.6, after], [0.6, swapped]),
    ...bend([-1.4, swapped], [-4, BRANCH.at[1]]),
    BRANCH.at,
  ];
}

export const LANES = { claude: lane(FAR), codex: lane(NEAR) };
export const LANE_Y = { claude: FAR, codex: NEAR };
