import { type RefObject, useLayoutEffect, useRef } from "react";

const calm = matchMedia("(prefers-reduced-motion: reduce)");

/**
 * Lets the elements with a `data-key` glide to their new place when `layout` changes. It
 * measures only then, and animates nothing but `transform`, so it costs nothing while text
 * streams in. (First, last, invert, play.)
 */
export function useGlide(container: RefObject<HTMLElement | null>, layout: string): void {
  const before = useRef(new Map<string, DOMRect>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new layout is the reason to measure
  useLayoutEffect(() => {
    const origin = container.current?.getBoundingClientRect();
    if (!origin) return;
    const after = new Map<string, DOMRect>();
    for (const element of container.current?.querySelectorAll<HTMLElement>("[data-key]") ?? []) {
      const key = element.dataset.key ?? "";
      const { x, y, width, height } = element.getBoundingClientRect();
      // Relative to the container, so that scrolling or moving the panel is not a change.
      const now = new DOMRect(x - origin.x, y - origin.y, width, height);
      after.set(key, now);
      const old = before.current.get(key);
      if (!old || calm.matches || (old.x === now.x && old.y === now.y)) continue;
      const from = `translate(${old.x - now.x}px, ${old.y - now.y}px)`;
      element.animate([{ transform: from }, { transform: "none" }], {
        duration: 220,
        easing: "ease-out",
      });
    }
    before.current = after;
  }, [layout]);
}
