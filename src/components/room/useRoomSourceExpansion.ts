import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

type SourceFrame = HTMLCanvasElement | HTMLVideoElement;
type Gsap = typeof import('gsap').gsap;
type Expansion = { timeline?: ReturnType<Gsap['timeline']>; layer: HTMLElement };
const loadGsap = () => import('gsap').then(({ gsap }) => gsap);
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
const FRAME_CLASS = 'absolute left-0 top-0 origin-top-left bg-black';
export const VIDEO_PREVIEW = '#room-video-frame video';

/** Copia um quadro mantendo a proporção da fonte. */
export function drawRoomSourceFrame(canvas: HTMLCanvasElement, source: SourceFrame | null): boolean {
  const context = canvas.getContext('2d');
  if (!context) return false;
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (!source) return false;
  const isVideo = source instanceof HTMLVideoElement;
  if (isVideo && source.readyState < 2) return false;
  const width = isVideo ? source.videoWidth : source.width;
  const height = isVideo ? source.videoHeight : source.height;
  if (!width || !height) return false;
  const scale = Math.min(canvas.width / width, canvas.height / height);
  const w = width * scale;
  const h = height * scale;
  try {
    context.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    return true;
  } catch {
    // O provedor pode trocar de quadro durante a cópia.
    return false;
  }
}

function captureFrame(stage: HTMLElement, selector: string | null, bounds: DOMRect) {
  const placeholder = () => {
    const element = document.createElement('div');
    element.className = `${FRAME_CLASS} bg-[radial-gradient(ellipse_at_center,var(--color-lu-elevated),transparent_70%)]`;
    return element;
  };
  if (!selector) return placeholder();
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 1280 / Math.max(bounds.width, bounds.height));
  canvas.width = Math.max(1, Math.round(bounds.width * scale));
  canvas.height = Math.max(1, Math.round(bounds.height * scale));
  canvas.className = FRAME_CLASS;
  return drawRoomSourceFrame(canvas, stage.querySelector<SourceFrame>(selector)) ? canvas : placeholder();
}

export function useRoomSourceExpansion(
  stageRef: RefObject<HTMLDivElement | null>,
  thumbnailLayerRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  hostPreviewVisible: boolean,
) {
  const engine = useRef<Gsap | null>(null);
  const animation = useRef<Expansion | null>(null);
  const clear = useCallback(() => {
    animation.current?.timeline?.kill();
    animation.current?.layer.replaceChildren();
    animation.current = null;
  }, []);

  // Uma captura da prévia não pode ficar visível após o Host ocultá-la.
  useLayoutEffect(clear, [clear, hostPreviewVisible]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const reduced = window.matchMedia(REDUCED_MOTION);
    void loadGsap().then((gsap) => { engine.current = gsap; }).catch(() => {});
    const observer = new ResizeObserver(clear);
    if (stageRef.current) observer.observe(stageRef.current);
    window.addEventListener('resize', clear);
    document.addEventListener('fullscreenchange', clear);
    reduced.addEventListener('change', clear);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', clear);
      document.removeEventListener('fullscreenchange', clear);
      reduced.removeEventListener('change', clear);
      clear();
    };
  }, [enabled, stageRef, clear]);

  return (incoming: string | null, outgoing: string | null, thumbnail?: HTMLElement) => {
    clear();
    if (!enabled || window.matchMedia(REDUCED_MOTION).matches) return;
    const stage = stageRef.current?.querySelector<HTMLElement>('[data-room-player-stage]');
    const layer = thumbnail ? thumbnailLayerRef.current : stage?.querySelector<HTMLElement>('[data-source-expansion]');
    if (!stage || !layer) return;

    const from = (thumbnail?.querySelector('canvas') ?? thumbnail)?.getBoundingClientRect();
    const to = stage.getBoundingClientRect();
    const origin = layer.getBoundingClientRect();
    if (!to.width || !to.height) return;
    const previous = captureFrame(stage, outgoing, to);
    const moving = captureFrame(stage, incoming, to);
    const box = { width: to.width, height: to.height, x: to.left - origin.left, y: to.top - origin.top };
    const fromThumbnail = from && from.width > 0 && from.height > 0;
    const expansion: Expansion = { layer };
    animation.current = expansion;

    const play = (gsap: Gsap) => {
      if (animation.current !== expansion) return;
      gsap.set(previous, box);
      if (fromThumbnail) {
        previous.classList.add('rounded-[18px]');
        moving.classList.add('rounded-[18px]');
        gsap.set(moving, {
          ...box, x: from.left - origin.left, y: from.top - origin.top,
          scaleX: from.width / to.width, scaleY: from.height / to.height,
        });
      } else {
        gsap.set(moving, { ...box, opacity: 0, scale: 0.98, transformOrigin: '50% 50%' });
      }
      layer.append(previous, moving);

      const duration = fromThumbnail ? 0.42 : 0.24;
      const timeline = gsap.timeline({ onComplete: clear })
        .to(moving, { x: box.x, y: box.y, scaleX: 1, scaleY: 1, duration, ease: 'power2.out' }, 0)
        .to(previous, { opacity: 0, duration: 0.1 }, duration - 0.1)
        .to(moving, { opacity: 0, duration: 0.07 }, duration - 0.07);
      if (!fromThumbnail) timeline.to(moving, { opacity: 1, duration: 0.1 }, 0);
      expansion.timeline = timeline;
    };

    if (engine.current) play(engine.current);
    else void loadGsap().then(play).catch(() => {
      if (animation.current === expansion) clear();
    });
  };
}
