import React, { useEffect, useState } from 'react';

const loadGsap = () => import('gsap').then(({ gsap }) => gsap);
const loadFlip = async () => {
  const [gsap, { Flip }] = await Promise.all([loadGsap(), import('gsap/Flip')]);
  gsap.registerPlugin(Flip);
  return { gsap, Flip };
};

function useMotionModule<T>(load: () => Promise<T>): T | null {
  const [module, setModule] = useState<T | null>(null);
  useEffect(() => {
    let cancelled = false;
    void load().then((result) => {
      if (!cancelled) setModule(result);
    }).catch(() => {}); // A interface continua funcional se o módulo não carregar.
    return () => { cancelled = true; };
  }, [load]);
  return module;
}

export const useGsap = () => useMotionModule(loadGsap);
export const useFlip = () => useMotionModule(loadFlip);
export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

type FlipEngine = Awaited<ReturnType<typeof loadFlip>>;
type FlipState = ReturnType<FlipEngine['Flip']['getState']>;
interface LayoutProps {
  engine: FlipEngine | null;
  layoutKey: string;
  elements: () => HTMLElement[];
  disabled?: boolean;
  enter?: { offsetY: number; duration: number; stagger?: number };
  children: React.ReactNode;
}

/** Mede antes do commit do React, inclusive quando a mudança chega pelo servidor. */
export class MotionLayout extends React.Component<LayoutProps, object, FlipState | null> {
  private animationContext: ReturnType<FlipEngine['gsap']['context']> | null = null;

  getSnapshotBeforeUpdate(previous: LayoutProps): FlipState | null {
    const { engine, layoutKey, elements, disabled } = this.props;
    if (disabled || previous.layoutKey === layoutKey) return null;
    if (previous.disabled) this.animationContext?.kill(false);
    else this.animationContext?.revert();
    this.animationContext = null;
    if (!engine || reducedMotion()) return null;
    return engine.Flip.getState(elements());
  }

  componentDidUpdate(_previous: LayoutProps, _state: object, snapshot: FlipState | null) {
    const { engine, elements, enter } = this.props;
    const targets = elements();
    if (!engine || !snapshot || targets.length === 0) return;
    const { gsap, Flip } = engine;
    this.animationContext = gsap.context(() => {
      Flip.from(snapshot, {
        targets,
        duration: 0.32,
        ease: 'power2.out',
        onEnter: (entered) => gsap.fromTo(entered, { y: enter?.offsetY ?? 7, opacity: 0 }, {
          y: 0, opacity: 1, duration: enter?.duration ?? 0.2,
          stagger: enter?.stagger ? { amount: enter.stagger } : 0,
          clearProps: 'transform,opacity',
        }),
      });
    });
  }

  componentWillUnmount() {
    this.animationContext?.revert();
  }

  render() {
    return this.props.children;
  }
}
