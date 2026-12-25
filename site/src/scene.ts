import {
  ACESFilmicToneMapping,
  BackSide,
  CanvasTexture,
  Color,
  DirectionalLight,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Quaternion,
  RepeatWrapping,
  Scene,
  ShadowMaterial,
  SphereGeometry,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import block from "./block.json";
import { type Area, CHANNEL_DEPTH, carve, GRAIN, THICKNESS } from "./geometry";
import { type Agent, ballAt, between, clamp, type Keys, PINS, type PinName, pinAt } from "./motion";
import { BALL, CHANNEL_WIDTH, type Point, SLAB } from "./track";

type View = { from: Vector3; to: Vector3 };
const view = (from: [number, number, number], to: Point): View => ({
  from: new Vector3(...from),
  to: new Vector3(...to, 0),
});

/** Where the camera is in each chapter. -1 is the top of the page. */
const VIEWS: Keys<View> = [
  [-1, view([-5, -30, 21], [0.25, 0.9])],
  [0, view([-11.5, -4.5, 8.5], [-7.3, 3.7])],
  [1, view([-8, -4, 9], [-2.6, 3.9])],
  [2, view([-0.4, -2.2, 9.4], [0.7, 4])],
  [3, view([9.6, -3.2, 7.2], [4.4, 4])],
  [4, view([6.6, -10.4, 8], [2.4, -2.1])],
  [5, view([-0.6, -11.2, 8.4], [-2.9, -2.2])],
  [6, view([-9.6, -10.6, 7], [-7, -2])],
];

/** An upright screen starts with the left half, or the whole block would be tiny. */
const NARROW_VIEWS: Keys<View> = [[-1, view([-9.5, -30, 23], [-4.3, 0.9])], ...VIEWS.slice(1)];

/** The studio's walls, from the ceiling down to a dark floor. The hard line makes metal look like metal. */
function horizon(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 512;
  const context = canvas.getContext("2d") as CanvasRenderingContext2D;
  const gradient = context.createLinearGradient(0, 0, 0, 512);
  gradient.addColorStop(0, "#a3aca9");
  gradient.addColorStop(0.3, "#7f8e89");
  gradient.addColorStop(0.47, "#c4cfcb");
  gradient.addColorStop(0.5, "#101e1a");
  gradient.addColorStop(0.6, "#1d3931");
  gradient.addColorStop(1, "#456258");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 4, 512);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** A dark studio with a few large lamps. The metal shows little else than their reflections. */
function studio(): Scene {
  const scene = new Scene();
  scene.add(
    new Mesh(
      new SphereGeometry(40, 48, 32).rotateX(Math.PI / 2),
      new MeshBasicMaterial({ map: horizon(), side: BackSide }),
    ),
  );
  const lamp = (size: Point, at: [number, number, number], power: number, warmth = 0) => {
    const color = new Color(power, power * (1 - warmth * 0.12), power * (1 - warmth * 0.28));
    const mesh = new Mesh(new PlaneGeometry(...size), new MeshBasicMaterial({ color }));
    mesh.position.set(...at);
    mesh.lookAt(0, 0, 0);
    scene.add(mesh);
  };
  lamp([26, 7], [-6, 22, 17], 5);
  lamp([7, 30], [-25, -2, 14], 3.6, 1);
  lamp([5, 26], [25, 4, 10], 4.5);
  lamp([18, 4], [4, -24, 12], 2.2, 1);
  lamp([8, 8], [6, 4, 28], 0.9);
  return scene;
}

/** Fine noise, as sandblasting leaves it before metal is colored. */
function grain(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 512;
  const context = canvas.getContext("2d") as CanvasRenderingContext2D;
  const image = context.createImageData(512, 512);
  for (let i = 0; i < image.data.length; i += 4) {
    image.data.fill(205 + Math.random() * 50, i, i + 3);
    image.data[i + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  const texture = new CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.anisotropy = 16;
  return texture;
}

/** Two thin lines around a ball. Without them nobody could see it roll. */
function lines(base: string, line: string): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 256;
  const context = canvas.getContext("2d") as CanvasRenderingContext2D;
  context.fillStyle = base;
  context.fillRect(0, 0, 4, 256);
  context.fillStyle = line;
  context.fillRect(0, 117, 4, 3);
  context.fillRect(0, 136, 4, 3);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

export interface Frame {
  chapter: number;
  released: number;
  /** Where the pointer is, from -1 to 1. */
  pointer: Point;
}

export class BlockScene {
  readonly #renderer: WebGLRenderer;
  readonly #scene = new Scene();
  readonly #camera = new PerspectiveCamera(26, 1, 1, 300);
  readonly #balls = {} as Record<Agent, Mesh>;
  readonly #pins = {} as Record<PinName, Mesh>;
  #size: Point = [1, 1];

  constructor(canvas: HTMLCanvasElement) {
    const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.#renderer = renderer;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    const generator = new PMREMGenerator(renderer);
    this.#scene.environment = generator.fromScene(studio(), 0.015).texture;
    generator.dispose();

    const noise = grain();
    const colored = (color: string, roughness: number, metalness = 0.88) =>
      new MeshPhysicalMaterial({
        ...{ color, roughness, metalness },
        ...{ roughnessMap: noise, bumpMap: noise, bumpScale: 0.08 },
        // The surfaces have no back, so light has to be stopped by the side that faces it.
        shadowSide: DoubleSide,
      });
    const bare = new MeshStandardMaterial({ color: "#e4e8e5", metalness: 1, roughness: 0.24 });
    const { top, chamfers, walls, letters } = carve(
      block as unknown as { metal: Area[]; engraved: Area[] },
    );
    this.#add(new Mesh(top, colored("#275f51", 0.48)));
    this.#add(new Mesh(chamfers, bare));
    this.#add(new Mesh(walls, colored("#2f6e5d", 0.5, 0.3)));
    this.#add(
      new Mesh(
        letters,
        new MeshStandardMaterial({
          ...{ color: "#eef1ee", metalness: 0.85, roughness: 0.42 },
          ...{ bumpMap: noise, bumpScale: 0.05 },
        }),
      ),
    );
    const { left, right, front, back } = SLAB;
    const [width, depth] = [right - left - 1, back - front - 1];
    const floor = new Mesh(new PlaneGeometry(width, depth), colored("#1b473c", 0.6, 0.7));
    const uv = floor.geometry.getAttribute("uv");
    for (let i = 0; i < uv.count; i++) {
      uv.setXY(i, uv.getX(i) * width * GRAIN, uv.getY(i) * depth * GRAIN);
    }
    floor.position.set((left + right) / 2, (front + back) / 2, -CHANNEL_DEPTH);
    this.#add(floor);

    const ground = new Mesh(new PlaneGeometry(120, 120), new ShadowMaterial({ opacity: 0.42 }));
    ground.position.z = -THICKNESS;
    ground.receiveShadow = true;
    this.#scene.add(ground);

    const sphere = new SphereGeometry(BALL, 64, 48);
    const ball = (map: CanvasTexture) =>
      this.#add(new Mesh(sphere, new MeshStandardMaterial({ map, metalness: 1, roughness: 0.13 })));
    this.#balls = {
      claude: ball(lines("#d98a5c", "#6d3513")),
      codex: ball(lines("#eef0f2", "#5b6166")),
    };
    const bar = new RoundedBoxGeometry(0.17, CHANNEL_WIDTH - 0.04, 1, 4, 0.05);
    for (const name of Object.keys(PINS) as PinName[])
      this.#pins[name] = this.#add(new Mesh(bar, bare));

    const sun = new DirectionalLight("#fff4e6", 2);
    sun.position.set(-9, 13, 19);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.radius = 5;
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.02;
    Object.assign(sun.shadow.camera, {
      left: -15,
      right: 15,
      top: 13,
      bottom: -13,
      near: 5,
      far: 50,
    });
    this.#scene.add(sun);
    this.#camera.up.set(0, 0, 1);
  }

  #add(mesh: Mesh): Mesh {
    mesh.castShadow = mesh.receiveShadow = true;
    this.#scene.add(mesh);
    return mesh;
  }

  resize(width: number, height: number) {
    this.#size = [width, height];
    this.#renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.#renderer.setSize(width, height, false);
    this.#camera.aspect = width / height;
  }

  draw({ chapter, released, pointer }: Frame) {
    for (const agent of ["claude", "codex"] as const) {
      this.#roll(this.#balls[agent], ballAt(agent, chapter, released));
    }
    for (const [name, [x, y]] of Object.entries(PINS) as [PinName, Point][]) {
      const down = pinAt(name, chapter, released);
      this.#pins[name].position.set(x, y, -0.26 - 0.85 * down);
    }
    this.#aim(chapter, pointer);
    this.#renderer.render(this.#scene, this.#camera);
  }

  /** Moves a ball and turns it as far as rolling there would. */
  #roll(ball: Mesh, [x, y]: Point) {
    const dx = x - ball.position.x;
    const dy = y - ball.position.y;
    const distance = Math.hypot(dx, dy);
    if (distance > 0) {
      const axis = new Vector3(-dy / distance, dx / distance, 0);
      ball.quaternion.premultiply(new Quaternion().setFromAxisAngle(axis, distance / BALL));
    }
    ball.position.set(x, y, BALL - CHANNEL_DEPTH);
  }

  #aim(chapter: number, [px, py]: Point) {
    const [width, height] = this.#size;
    const aspect = width / height;
    const { from, to, t } = between(aspect < 1 ? NARROW_VIEWS : VIEWS, chapter);
    const target = from.to.clone().lerp(to.to, t);
    const position = from.from.clone().lerp(to.from, t);
    // 0 at the top of the page and 1 once the story has begun.
    const inside = clamp(chapter + 1);
    // On a narrow screen the camera steps back, less so for close-ups, which may be cropped.
    const start = aspect < 1 ? 0.9 : 1.56;
    const widest = start + (1.1 - start) * inside;
    const back = Math.max(1, widest / aspect);
    position.sub(target).multiplyScalar(back).add(target);
    const sway = 1 - 0.6 * inside;
    position.x += px * 2.2 * sway;
    position.z -= py * 1.2 * sway;
    this.#camera.position.copy(position);
    this.#camera.lookAt(target);
    // Moves the picture away from the text: down below the title, then to the right or up.
    const wide = width > 900;
    const x = wide ? 0.17 * inside : 0;
    const y =
      (wide ? 0.165 : aspect < 0.6 ? 0.27 : 0.17) * (1 - inside) - (wide ? 0 : 0.2 * inside);
    this.#camera.setViewOffset(width, height, -x * width, -y * height, width, height);
  }
}
