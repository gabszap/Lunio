import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { reducedMotion, useGsap } from '../motion';

type Direction = 'detail' | 'catalog';
interface PendingPoster {
  copy: HTMLElement;
  from: DOMRect;
  direction: Direction;
  returnTo?: HTMLElement;
}

interface RunningPoster {
  destination: HTMLElement;
  bounds: DOMRect;
  cleanup(): void;
}

function visibleBounds(element: HTMLElement | null) {
  const box = element?.getBoundingClientRect();
  if (!box?.width || !box.height) return null;
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const hit = document.elementFromPoint(x, y);
  return hit && element?.contains(hit) ? box : null;
}

export function useCatalogPosterMotion(selected: boolean) {
  const gsap = useGsap();
  const scope = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const pending = useRef<PendingPoster | null>(null);
  const running = useRef<RunningPoster | null>(null);
  const [direction, setDirection] = useState<Direction | null>(null);

  const clear = useCallback(() => {
    running.current?.cleanup();
    running.current = null;
  }, []);

  const prepare = (source: HTMLElement | null, next: Direction) => {
    clear();
    const from = gsap && !reducedMotion() ? visibleBounds(source) : null;
    if (!source || !from) {
      pending.current = null;
      setDirection(null);
      return;
    }
    const copy = source.cloneNode(true) as HTMLElement;
    copy.removeAttribute('data-catalog-poster');
    copy.dataset.catalogPosterMotion = next;
    copy.setAttribute('aria-hidden', 'true');
    const image = copy.querySelector('img');
    if (image) image.loading = 'eager';
    pending.current = { copy, from, direction: next };
    setDirection(next);
  };

  const captureCard = (event: MouseEvent<HTMLDivElement>) => {
    if (selected || !(event.target instanceof Element)) return false;
    const card = event.target.closest<HTMLButtonElement>('button[data-catalog-card]');
    if (!card || !scope.current?.contains(card)) return false;
    origin.current = card;
    prepare(card.querySelector('[data-catalog-poster="card"]'), 'detail');
    return true;
  };

  const captureReturn = () => {
    prepare(scope.current?.querySelector('[data-catalog-poster="detail"]') ?? null, 'catalog');
    if (pending.current) pending.current.returnTo = origin.current?.querySelector('[data-catalog-poster="card"]') ?? undefined;
    returnFocus.current = origin.current;
    origin.current = null;
  };

  useLayoutEffect(() => {
    const request = pending.current;
    pending.current = null;
    const focus = returnFocus.current;
    returnFocus.current = null;
    if (!request && !focus) return;
    const frame = requestAnimationFrame(() => {
      if (focus?.isConnected) focus.focus({ preventScroll: true });
      if (!gsap || !request || reducedMotion() || selected !== (request.direction === 'detail')) return;
      const destination = request.direction === 'detail'
        ? scope.current?.querySelector<HTMLElement>('[data-catalog-poster="detail"]')
        : request.returnTo;
      const to = visibleBounds(destination ?? null);
      if (!destination || !to) return;
      const { copy, from } = request;
      const visibility = destination.style.visibility;
      destination.style.visibility = 'hidden';
      Object.assign(copy.style, {
        position: 'fixed', zIndex: '120', pointerEvents: 'none', margin: '0',
        left: to.left + 'px', top: to.top + 'px', width: to.width + 'px', height: to.height + 'px',
        transition: 'none', transformOrigin: 'top left',
      });
      document.body.append(copy);
      const tween = gsap.fromTo(copy, {
        x: from.left - to.left, y: from.top - to.top,
        scaleX: from.width / to.width, scaleY: from.height / to.height,
      }, { x: 0, y: 0, scaleX: 1, scaleY: 1, duration: 0.42, ease: 'power2.out', onComplete: clear });
      running.current = {
        destination,
        bounds: to,
        cleanup: () => {
          tween.kill();
          copy.remove();
          destination.style.visibility = visibility;
        },
      };
    });
    return () => cancelAnimationFrame(frame);
  }, [clear, gsap, selected]);

  useEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onScroll = () => {
      const flight = running.current;
      if (!flight) return;
      const current = flight.destination.getBoundingClientRect();
      // O scroll da troca de rota pode ser entregue depois do primeiro quadro.
      if (Math.abs(current.top - flight.bounds.top) > 1 || Math.abs(current.left - flight.bounds.left) > 1) clear();
    };
    window.addEventListener('resize', clear);
    window.addEventListener('scroll', onScroll, true);
    preference.addEventListener('change', clear);
    return () => {
      window.removeEventListener('resize', clear);
      window.removeEventListener('scroll', onScroll, true);
      preference.removeEventListener('change', clear);
      clear();
    };
  }, [clear]);

  return { scope, origin, direction, captureCard, captureReturn, resetDirection: () => setDirection(null) };
}
