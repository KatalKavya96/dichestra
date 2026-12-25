import {
  BackSide,
  CanvasTexture,
  Color,
  DirectionalLight,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NeutralToneMapping,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Quaternion,
  RepeatWrapping,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import block from "./block.json";
import { CHANNEL_DEPTH, carve, GRAIN } from "./geometry";
import { type Agent, ballAt, between, clamp, type Keys, PINS, type PinName, pinAt } from "./motion";
import { BALL, CHANNEL_WIDTH, type Point, SLAB } from "./track";

type View = { from: Vector3; to: Vector3 };
const view = (from: [number, number, number], to: Point): View => ({
  from: new Vector3(...from),
  to: new Vector3(...to, 0),
});

/** Where the camera is in each chapter. -1 is the top of the page. */
const VIEWS: Keys<View> = [
  [-1, view([-2.5, -33, 17], [0.25, 0.9])],
  [0, view([-11.5, -4.5, 8.5], [-7.3, 3.7])],
  [1, view([-8, -4, 9], [-2.6, 3.9])],
  [2, view([-0.4, -2.2, 9.4], [0.7, 4])],
  [3, view([9.6, -3.2, 7.2], [4.4, 4])],
  [4, view([4.6, -9.4, 10.6], [2.3, -2])],
  [5, view([-1.6, -9.8, 10.4], [-2.9, -2])],
  [6, view([-9.4, -9.6, 8.6], [-7, -1.9])],
];

/** An upright screen looks at the block from a bit higher, where it fills more of the height. */
const UPRIGHT_VIEWS: Keys<View> = [[-1, view([-2.5, -31, 21], [0.1, 0.9])], ...VIEWS.slice(1)];

/** The studio's walls, from the ceiling down to a dark floor. The hard line makes metal look like metal. */
function horizon(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 512;
  const context = canvas.getContext("2d") as CanvasRenderingContext2D;
  const gradient = context.createLinearGradient(0, 0, 0, 512);
  gradient.addColorStop(0, "#2b2d2e");
  gradient.addColorStop(0.36, "#2a2c2d");
  gradient.addColorStop(0.49, "#8d9294");
  gradient.addColorStop(0.51, "#0a0a0b");
  gradient.addColorStop(0.75, "#16191a");
  gradient.addColorStop(1, "#202524");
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
  lamp([36, 8], [0, 25, 13.5], 2);
  lamp([5, 30], [-26, 0, 11], 2.4, 1);
  lamp([5, 30], [26, 2, 11], 6);
  lamp([18, 9], [-8, 6, 27], 1.1);
  lamp([22, 2.5], [0, -26, 9], 3);
  return scene;
}

/** Fine noise, as sandblasting leaves it before metal is colored. */
function grain(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const context = canvas.getContext("2d") as CanvasRenderingContext2D;
  const image = context.createImageData(256, 256);
  const pixels = new Uint32Array(image.data.buffer);
  for (let i = 0; i < pixels.length; i++) {
    pixels[i] = 0xff000000 + (205 + Math.floor(Math.random() * 50)) * 0x010101;
  }
  context.putImageData(image, 0, 0);
  const texture = new CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.anisotropy = 4;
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
  #balls = {} as Record<Agent, Mesh>;
  readonly #pins = {} as Record<PinName, Mesh>;
  #size: Point = [1, 1];
  /** What the balls and pins were last placed for. */
  #at = "";

  constructor(canvas: HTMLCanvasElement) {
    const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.#renderer = renderer;
    renderer.toneMapping = NeutralToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    // The light never moves, so shadows are drawn again only when a ball or a pin has moved.
    renderer.shadowMap.autoUpdate = false;
    const generator = new PMREMGenerator(renderer);
    // Asking whether a shader is fine makes the page wait for it. The tests draw the block anyway.
    renderer.debug.checkShaderErrors = false;
    this.#scene.environment = generator.fromScene(studio(), 0.015).texture;
    generator.dispose();
  }

  #build() {
    const noise = grain();
    const colored = (color: string, roughness: number, metalness = 0.88) =>
      new MeshStandardMaterial({
        ...{ color, roughness, metalness },
        roughnessMap: noise,
        // The surfaces have no back, so light has to be stopped by the side that faces it.
        shadowSide: DoubleSide,
      });
    const bare = new MeshStandardMaterial({ color: "#b9cfc5", metalness: 1, roughness: 0.18 });
    const { top, chamfers, walls, letters, labels } = carve(
      block as unknown as Parameters<typeof carve>[0],
    );
    this.#add(new Mesh(top, colored("#4a625a", 0.38)), true);
    this.#add(new Mesh(chamfers, bare));
    this.#add(new Mesh(walls, colored("#455c54", 0.42, 0.8)), true);
    this.#add(
      new Mesh(
        letters,
        new MeshStandardMaterial({ color: "#cfe0d8", metalness: 1, roughness: 0.16 }),
      ),
    );
    // Laser marks are matt and pale, so they can be read in any light.
    this.#add(
      new Mesh(
        labels,
        new MeshStandardMaterial({ color: "#d5dcd9", emissive: "#4a504d", roughness: 0.85 }),
      ),
    );
    const { left, right, front, back } = SLAB;
    const [width, depth] = [right - left - 1, back - front - 1];
    const floor = new Mesh(new PlaneGeometry(width, depth), colored("#2f403a", 0.5, 0.85));
    const uv = floor.geometry.getAttribute("uv");
    for (let i = 0; i < uv.count; i++) {
      uv.setXY(i, uv.getX(i) * width * GRAIN, uv.getY(i) * depth * GRAIN);
    }
    floor.position.set((left + right) / 2, (front + back) / 2, -CHANNEL_DEPTH);
    this.#add(floor);

    const sphere = new SphereGeometry(BALL, 48, 32);
    const ball = (map: CanvasTexture) =>
      this.#add(
        new Mesh(
          sphere,
          new MeshStandardMaterial({ map, metalness: 1, roughness: 0.15, envMapIntensity: 1.7 }),
        ),
        true,
      );
    this.#balls = {
      claude: ball(lines("#d98a5c", "#6d3513")),
      codex: ball(lines("#eef0f2", "#5b6166")),
    };
    const bar = new RoundedBoxGeometry(0.17, CHANNEL_WIDTH - 0.04, 1, 4, 0.05);
    for (const name of Object.keys(PINS) as PinName[])
      this.#pins[name] = this.#add(new Mesh(bar, bare), true);

    const sun = new DirectionalLight("#ffffff", 0.75);
    sun.position.set(-9, 13, 19);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1536, 1536);
    sun.shadow.radius = 5;
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.02;
    Object.assign(sun.shadow.camera, {
      left: -13,
      right: 13,
      top: 10,
      bottom: -10,
      near: 5,
      far: 50,
    });
    this.#scene.add(sun);
    this.#camera.up.set(0, 0, 1);
  }

  #add(mesh: Mesh, casts = false): Mesh {
    mesh.castShadow = casts;
    mesh.receiveShadow = true;
    this.#scene.add(mesh);
    return mesh;
  }

  /** Prepares everything the first picture needs, without blocking the page where the browser can. */
  async ready(frame: Frame) {
    // Lets the page react to its visitor between the two longest steps.
    await new Promise((resolve) => setTimeout(resolve));
    this.#build();
    this.#place(frame);
    await this.#renderer.compileAsync(this.#scene, this.#camera);
  }

  /** `sharpness` is how many pixels are drawn for each pixel of the layout. */
  resize(width: number, height: number, sharpness: number) {
    this.#size = [width, height];
    this.#renderer.setPixelRatio(sharpness);
    this.#renderer.setSize(width, height, false);
    this.#camera.aspect = width / height;
  }

  draw(frame: Frame) {
    this.#place(frame);
    this.#renderer.render(this.#scene, this.#camera);
  }

  #place({ chapter, released, pointer }: Frame) {
    const at = `${chapter} ${released}`;
    if (at !== this.#at) {
      this.#at = at;
      let moved = false;
      for (const agent of ["claude", "codex"] as const) {
        moved = this.#roll(this.#balls[agent], ballAt(agent, chapter, released)) || moved;
      }
      for (const [name, [x, y]] of Object.entries(PINS) as [PinName, Point][]) {
        const { position } = this.#pins[name];
        const z = -0.26 - 0.85 * pinAt(name, chapter, released);
        moved ||= z !== position.z;
        position.set(x, y, z);
      }
      this.#renderer.shadowMap.needsUpdate ||= moved;
    }
    this.#aim(chapter, pointer);
  }

  /** Moves a ball and turns it as far as rolling there would. Says whether it moved. */
  #roll(ball: Mesh, [x, y]: Point): boolean {
    const dx = x - ball.position.x;
    const dy = y - ball.position.y;
    const distance = Math.hypot(dx, dy);
    if (distance === 0) return false;
    const axis = new Vector3(-dy / distance, dx / distance, 0);
    ball.quaternion.premultiply(new Quaternion().setFromAxisAngle(axis, distance / BALL));
    ball.position.set(x, y, BALL - CHANNEL_DEPTH);
    return true;
  }

  #aim(chapter: number, [px, py]: Point) {
    const [width, height] = this.#size;
    const aspect = width / height;
    // The style sheet asks the same: is the text beside the picture or below it?
    const upright = aspect <= 1;
    const { from, to, t } = between(upright ? UPRIGHT_VIEWS : VIEWS, chapter);
    const target = from.to.clone().lerp(to.to, t);
    const position = from.from.clone().lerp(to.from, t);
    // 0 at the top of the page and 1 once the story has begun.
    const inside = clamp(chapter + 1);
    // On a narrow screen the camera steps back, less so for close-ups, which may be cropped.
    const start = upright ? 1.36 : 1.56;
    const widest = start + (1.1 - start) * inside;
    // At the top of the page the whole block shows, with room around it.
    const back = Math.max(1, widest / aspect) * (1.14 - 0.14 * inside);
    position.sub(target).multiplyScalar(back).add(target);
    const sway = 1 - 0.6 * inside;
    position.x += px * 2.2 * sway;
    position.z -= py * 1.2 * sway;
    this.#camera.position.copy(position);
    this.#camera.lookAt(target);
    // Moves the picture away from the text: down below the title, then to the right or up.
    const x = upright ? 0 : 0.2 * inside;
    const below = upright ? (aspect < 0.65 ? 0.2 : 0.12) : height < 500 ? 0.3 : 0.24;
    const above = upright ? (height < 620 ? 0.27 : 0.2) : 0;
    const y = below * (1 - inside) - above * inside;
    this.#camera.setViewOffset(width, height, -x * width, -y * height, width, height);
  }
}
