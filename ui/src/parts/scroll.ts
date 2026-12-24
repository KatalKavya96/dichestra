import { type RefObject, useCallback, useEffect, useRef } from "react";

const restorers = new Set<() => void>();

/** Moving a panel takes it out of the page for a moment, and the browser forgets how far it was scrolled. */
export function restoreScroll(): void {
  for (const restore of restorers) restore();
}

/**
 * Stays at the end as things are added, unless the user has scrolled up to read. Returns
 * what to call after each scroll, and what to call when the content has grown.
 */
export function useFollow(scroller: RefObject<HTMLElement | null>) {
  const position = useRef<{ top: number; following: boolean }>({ top: 0, following: true });

  const follow = useCallback(() => {
    const element = scroller.current;
    if (element && position.current.following) element.scrollTop = element.scrollHeight;
  }, [scroller]);

  const onScroll = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const { scrollTop: top, scrollHeight, clientHeight } = element;
    position.current = { top, following: scrollHeight - top - clientHeight < 50 };
  }, [scroller]);

  useEffect(() => {
    const restore = () => {
      const element = scroller.current;
      const { top, following } = position.current;
      if (element) element.scrollTop = following ? element.scrollHeight : top;
    };
    restorers.add(restore);
    return () => void restorers.delete(restore);
  }, [scroller]);

  return { follow, onScroll };
}
