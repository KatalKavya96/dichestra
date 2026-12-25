/**
 * Works out the outlines of the carved block and saves them to src/block.json, so that the page needs
 * neither a font parser nor a polygon library. Run `pnpm site:carve` after changing the track or text.
 */
import { readFile, writeFile } from "node:fs/promises";
import Clipper from "clipper-lib";
import { create } from "fontkit";
import * as track from "./src/track.ts";

type Ring = [number, number][];
type Path = { X: number; Y: number }[];
interface Area {
  outer: Ring;
  holes: Ring[];
}

const SCALE = 10_000;
const { ClipperOffset, JoinType, EndType, ClipType, PolyType, PolyFillType } = Clipper;

const toPath = (points: readonly track.Point[]): Path =>
  points.map(([x, y]) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) }));

function offset(paths: Path[], by: number, end = EndType.etClosedPolygon): Path[] {
  const tool = new ClipperOffset(2, 0.0006 * SCALE);
  tool.AddPaths(paths, JoinType.jtRound, end);
  const result: Path[] = [];
  tool.Execute(result, by * SCALE);
  return result;
}

function combine(type: number, subject: Path[], clip: Path[], fill = PolyFillType.pftNonZero) {
  const tool = new Clipper.Clipper();
  tool.AddPaths(subject, PolyType.ptSubject, true);
  if (clip.length) tool.AddPaths(clip, PolyType.ptClip, true);
  const tree = new Clipper.PolyTree();
  tool.Execute(type, tree, fill, fill);
  return tree;
}

/** Every ring has the metal on its left, seen in the direction of its points. */
function areas(tree: InstanceType<typeof Clipper.PolyTree>, metalInside: boolean): Area[] {
  const ring = (path: Path, counterclockwise: boolean): Ring => {
    const clean = Clipper.Clipper.CleanPolygon(path, 0.0004 * SCALE) as Path;
    if (Clipper.Clipper.Area(clean) > 0 !== counterclockwise) clean.reverse();
    return clean.map(({ X, Y }) => [X / SCALE, Y / SCALE]);
  };
  return Clipper.JS.PolyTreeToExPolygons(tree).map((area: { outer: Path; holes: Path[] }) => ({
    outer: ring(area.outer, metalInside),
    holes: area.holes.map((hole) => ring(hole, !metalInside)),
  }));
}

function circle([x, y]: track.Point, radius: number): track.Point[] {
  return Array.from({ length: 96 }, (_, i) => {
    const angle = (i / 96) * 2 * Math.PI;
    return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)] as const;
  });
}

const font = create(
  await readFile(
    new URL(
      "../node_modules/@fontsource-variable/inter/files/inter-latin-opsz-normal.woff2",
      import.meta.url,
    ),
  ),
);

interface Label {
  text: string;
  /** The baseline, at the start of the text or at its middle. */
  at: track.Point;
  capHeight: number;
  weight: number;
  centered?: boolean;
}

function lettering({ text, at, capHeight, weight, centered }: Label): Path[] {
  if (!("getVariation" in font)) throw new Error("Expected a single variable font");
  const face = font.getVariation({ wght: weight, opsz: 32 });
  const size = capHeight / face.capHeight;
  const run = face.layout(text);
  let pen = at[0] - (centered ? (run.advanceWidth * size) / 2 : 0);
  const paths: Path[] = [];
  run.glyphs.forEach((glyph, index) => {
    let points: track.Point[] = [];
    const add = (x: number, y: number) => points.push([pen + x * size, at[1] + y * size]);
    let [px, py] = [0, 0];
    for (const { command, args } of glyph.path.commands) {
      const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = args;
      if (command === "moveTo" || command === "lineTo") {
        add(a, b);
        [px, py] = [a, b];
      } else if (command === "closePath") {
        paths.push(toPath(points));
        points = [];
      } else {
        const cubic = command === "bezierCurveTo";
        const [ex, ey] = cubic ? [e, f] : [c, d];
        for (let i = 1; i <= 10; i++) {
          const t = i / 10;
          const u = 1 - t;
          const mix = (p: number, q: number, r: number, s: number) =>
            cubic
              ? u ** 3 * p + 3 * u * u * t * q + 3 * u * t * t * r + t ** 3 * s
              : u * u * p + 2 * u * t * q + t * t * s;
          add(mix(px, a, c, ex), mix(py, b, d, ey));
        }
        [px, py] = [ex, ey];
      }
    }
    pen += (run.positions[index]?.xAdvance ?? 0) * size;
  });
  return paths;
}

const { left, right, front, back, corner } = track.SLAB;
const slab = offset(
  [
    toPath([
      [left + corner, front + corner],
      [right - corner, front + corner],
      [right - corner, back - corner],
      [left + corner, back - corner],
    ]),
  ],
  corner,
);
const channels = [
  ...offset(Object.values(track.LANES).map(toPath), track.CHANNEL_WIDTH / 2, EndType.etOpenRound),
  ...offset(
    track.BRIDGES.map((x) =>
      toPath([
        [x, track.LANE_Y.codex],
        [x, track.LANE_Y.claude],
      ]),
    ),
    track.BRIDGE_WIDTH / 2,
    EndType.etOpenRound,
  ),
  toPath(circle(track.GOAL.at, track.GOAL.radius)),
  toPath(circle(track.BRANCH.at, track.BRANCH.radius)),
];
const carved = Clipper.Clipper.PolyTreeToPaths(combine(ClipType.ctDifference, slab, channels));
// A cutter cannot leave a knife edge where channels part, so those tips are rounded.
const rounded = offset(offset(carved, -0.1), 0.1);
const metal = areas(combine(ClipType.ctUnion, rounded, [], PolyFillType.pftEvenOdd), true);

const start = track.GOAL.at[0];
const small = { capHeight: 0.24, weight: 500, centered: true };
const name: Label = { text: "Dichestra", at: [-9.75, 0.28], capHeight: 1.24, weight: 600 };
const labels: Label[] = [
  { text: "Goal", at: [start, 2.36], ...small },
  { text: "Claude Code", at: [-2.6, 5.92], ...small },
  { text: "Codex", at: [-2.6, 3.72], ...small },
  { text: "Check", at: [4.3, 3.95], ...small },
  { text: "Review", at: [2.6, -4.42], ...small },
  { text: "Merge", at: [-2.7, -4.42], ...small },
  { text: "Your branch", at: [start, -4.42], ...small },
];
// The three bars of the logo, as high as the capital D.
const logo = offset(
  [
    [6.1, 1.02],
    [6.62, 0.73],
    [7.14, 1.24],
  ].map(([x = 0, height = 0]) =>
    toPath([
      [x, 0.39],
      [x, 0.17 + height],
    ]),
  ),
  0.11,
  EndType.etOpenRound,
);
const outlines = (paths: Path[]) => areas(combine(ClipType.ctUnion, paths, []), false);
const engraved = outlines([...lettering(name), ...logo]);
const printed = outlines(labels.flatMap(lettering));

const file = new URL("./src/block.json", import.meta.url);
await writeFile(file, `${JSON.stringify({ metal, engraved, printed })}\n`);
