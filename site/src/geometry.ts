import { BufferGeometry, Float32BufferAttribute, ShapeUtils, Vector2 } from "three";
import type { Point } from "./track";

export interface Area {
  outer: Point[];
  holes: Point[][];
}

/** Collects triangles. Each corner has its own normal, so edges stay as sharp as they are given. */
class Mesh {
  readonly #positions: number[] = [];
  readonly #normals: number[] = [];

  triangle(corners: readonly (readonly number[])[], normals: readonly (readonly number[])[]) {
    for (const [x = 0, y = 0, z = 0] of corners) this.#positions.push(x, y, z);
    for (const [x = 0, y = 0, z = 0] of normals) this.#normals.push(x, y, z);
  }

  build(): BufferGeometry {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute(this.#positions, 3));
    geometry.setAttribute("normal", new Float32BufferAttribute(this.#normals, 3));
    // Seen from above, for the grain of the metal.
    const grain: number[] = [];
    for (let i = 0; i < this.#positions.length; i += 3) {
      grain.push((this.#positions[i] ?? 0) * GRAIN, (this.#positions[i + 1] ?? 0) * GRAIN);
    }
    geometry.setAttribute("uv", new Float32BufferAttribute(grain, 2));
    return geometry;
  }
}

/** How often the pattern of the metal repeats in one unit. */
export const GRAIN = 0.65;

const UP = [0, 0, 1];

/** The normals of a ring's edges, pointing away from the metal, which is always on the left. */
function edgeNormals(ring: readonly Point[]): Point[] {
  return ring.map(([x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length] as Point;
    const length = Math.hypot(nx - x, ny - y) || 1;
    return [(ny - y) / length, (x - nx) / length] as const;
  });
}

/** Moves a ring's outline into the metal, to make room for a chamfer. */
function inset(ring: readonly Point[], by: number): Point[] {
  const normals = edgeNormals(ring);
  return ring.map(([x, y], i) => {
    const [ax, ay] = normals.at(i - 1) as Point;
    const [bx, by2] = normals[i] as Point;
    // At a corner the outline moves further than the edges do, but not without limit.
    const scale = by / Math.max(0.4, 1 + ax * bx + ay * by2);
    return [x - (ax + bx) * scale, y - (ay + by2) * scale] as const;
  });
}

function cap(mesh: Mesh, outer: Point[], holes: Point[][], z: number) {
  const toVectors = (ring: Point[]) => ring.map(([x, y]) => new Vector2(x, y));
  const contour = toVectors(outer);
  const openings = holes.map(toVectors);
  const all = [contour, ...openings].flat();
  for (const corners of ShapeUtils.triangulateShape(contour, openings)) {
    const points = corners.map((i) => all[i] as Vector2);
    if (ShapeUtils.area(points) < 0) points.reverse();
    mesh.triangle(
      points.map(({ x, y }) => [x, y, z]),
      [UP, UP, UP],
    );
  }
}

/** A band between two outlines of the same ring. `tilt` is how much it faces up. */
function band(mesh: Mesh, ring: Point[], upper: Point[], lower: Point[], z: Point, tilt: number) {
  const flat = Math.sqrt(1 - tilt * tilt);
  const edges = edgeNormals(ring);
  // Neighbors that turn only a little belong to one curve and share a normal. Others form an edge.
  const between = (a: Point, b: Point): number[] | undefined => {
    if (a[0] * b[0] + a[1] * b[1] < 0.88) return;
    const length = Math.hypot(a[0] + b[0], a[1] + b[1]);
    return [((a[0] + b[0]) / length) * flat, ((a[1] + b[1]) / length) * flat, tilt];
  };
  edges.forEach((edge, i) => {
    const j = (i + 1) % ring.length;
    const own = [edge[0] * flat, edge[1] * flat, tilt];
    const start = between(edges.at(i - 1) as Point, edge) ?? own;
    const end = between(edge, edges[j] as Point) ?? own;
    const [a, b] = [upper[i] as Point, upper[j] as Point].map((p) => [...p, z[0]]);
    const [c, d] = [lower[i] as Point, lower[j] as Point].map((p) => [...p, z[1]]);
    if (!a || !b || !c || !d) return;
    mesh.triangle([a, c, d], [start, start, end]);
    mesh.triangle([a, d, b], [start, end, end]);
  });
}

function inside([x, y]: Point, ring: readonly Point[]): boolean {
  let odd = false;
  ring.forEach(([ax, ay], i) => {
    const [bx, by] = ring.at(i - 1) as Point;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) odd = !odd;
  });
  return odd;
}

const CHAMFER = 0.035;
const OUTER_CHAMFER = 0.07;
export const CHANNEL_DEPTH = 0.55;
const ENGRAVING = { chamfer: 0.012, depth: 0.05 };
const THICKNESS = 1.05;

/** Turns the outlines into the block's surfaces, one geometry for each finish. */
export function carve(block: Record<"metal" | "engraved" | "printed", Area[]>) {
  const top = new Mesh();
  const chamfers = new Mesh();
  const walls = new Mesh();
  const letters = new Mesh();
  const labels = new Mesh();

  const cut = (ring: Point[], chamfer: number, depth: number, wall: Mesh) => {
    const upper = inset(ring, chamfer);
    band(chamfers, ring, upper, ring, [0, -chamfer], Math.SQRT1_2);
    band(wall, ring, ring, ring, [-chamfer, -depth], 0);
    return upper;
  };

  for (const { outer, holes } of block.metal) {
    // Only the piece with a hole reaches the outside of the block. The others stand in the channels.
    const isRim = holes.length > 0;
    const contour = cut(
      outer,
      isRim ? OUTER_CHAMFER : CHAMFER,
      isRim ? THICKNESS : CHANNEL_DEPTH,
      walls,
    );
    const openings = holes.map((ring) => cut(ring, CHAMFER, CHANNEL_DEPTH, walls));
    const rings: Point[][] = [];
    const belongs = (glyph: Area) => {
      const first = glyph.outer[0] as Point;
      return inside(first, outer) && !holes.some((hole) => inside(first, hole));
    };
    for (const glyph of block.engraved.filter(belongs)) {
      const { chamfer, depth } = ENGRAVING;
      rings.push(cut(glyph.outer, chamfer, depth, walls));
      cap(letters, glyph.outer, glyph.holes, -depth);
      for (const counter of glyph.holes) cap(top, cut(counter, chamfer, depth, walls), [], 0);
    }
    // The labels lie flat in the surface, which saves a third of all triangles.
    for (const glyph of block.printed.filter(belongs)) {
      rings.push(glyph.outer);
      cap(labels, glyph.outer, glyph.holes, 0);
      for (const counter of glyph.holes) cap(top, counter, [], 0);
    }
    cap(top, contour, [...openings, ...rings], 0);
  }
  return {
    top: top.build(),
    chamfers: chamfers.build(),
    walls: walls.build(),
    letters: letters.build(),
    labels: labels.build(),
  };
}
