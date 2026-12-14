import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VideoAddon } from '../../lib/addons';
import { fetchStreams, sortStreams, type SourceResult, type StreamOption, type StreamTarget } from '../../lib/streams';
import { detectBrowserSupport } from '../../lib/streamPlayability';
import { findLastUsedRelease, LAST_RELEASE_CHANGE, LAST_RELEASE_KEY } from '../../lib/lastUsedRelease';

export interface StreamsState {
  status: 'idle' | 'loading' | 'done';
  options: StreamOption[];
  failedSources: number;
  dropped: number;
  pending: number;
}

const IDLE: StreamsState = { status: 'idle', options: [], failedSources: 0, dropped: 0, pending: 0 };

export function reduceStreams(state: StreamsState, result: SourceResult): StreamsState {
  const pending = Math.max(0, state.pending - 1);
  return {
    status: pending === 0 ? 'done' : 'loading',
    options: sortStreams([...state.options, ...result.options]),
    failedSources: state.failedSources + (result.failed ? 1 : 0),
    dropped: state.dropped + result.dropped,
    pending,
  };
}

/** Chave estável do alvo: o mesmo conteúdo dá a mesma chave, mesmo com outra identidade de objeto. */
export function targetKeyOf(target: StreamTarget | null): string {
  return target ? JSON.stringify([target.type, target.videoId, target.season, target.episode, target.seriesId]) : '';
}

/** Pede os streams ao trocar de alvo; o resultado de um alvo anterior nunca chega ao estado. */
export function useStreams(addons: VideoAddon[], target: StreamTarget | null) {
  const [request, setRequest] = useState({ key: '', state: IDLE });
  const [attempt, setAttempt] = useState(0);
  const [lastUsed, setLastUsed] = useState<{ targetKey: string; optionKey: string } | null>(null);
  const addonsRef = useRef(addons);
  addonsRef.current = addons;
  const targetRef = useRef(target);
  targetRef.current = target;

  // Só o conjunto de addons e o alvo reiniciam o pedido, não a identidade dos objetos
  const addonsKey = addons.map((a) => a.id).join('|');
  const targetKey = targetKeyOf(target);
  const requestKey = JSON.stringify([addonsKey, targetKey, attempt]);
  const state = request.key === requestKey ? request.state : IDLE;

  useEffect(() => {
    const list = addonsRef.current;
    const current = targetRef.current;
    if (!current || list.length === 0) {
      setRequest({ key: requestKey, state: IDLE });
      return;
    }
    const ctrl = new AbortController();
    setRequest({ key: requestKey, state: { ...IDLE, status: 'loading', pending: list.length } });
    const updateState = (update: (state: StreamsState) => StreamsState) => {
      if (ctrl.signal.aborted) return;
      setRequest((current) => current.key === requestKey ? { key: requestKey, state: update(current.state) } : current);
    };
    (async () => {
      const support = await detectBrowserSupport();
      if (ctrl.signal.aborted) return;
      await fetchStreams(list, current, {
        support,
        signal: ctrl.signal,
        onSource: (r) => updateState((s) => reduceStreams(s, r)),
      });
      // addon que não entende este id não responde: fecha a conta
      updateState((s) => s.status === 'loading' ? { ...s, status: 'done', pending: 0 } : s);
    })().catch(() => {
      // Falha fora das fontes (suporte do navegador, fetchStreams): sem isso ficaria carregando para sempre
      updateState((s) =>
        s.status === 'loading' ? { ...s, status: 'done', pending: 0, failedSources: Math.max(1, s.failedSources) } : s,
      );
    });
    return () => ctrl.abort();
  }, [requestKey]);

  useEffect(() => {
    const current = targetRef.current;
    if (!current || state.options.length === 0) return;
    let lookup = 0;
    const refresh = () => {
      const request = ++lookup;
      void findLastUsedRelease(current, state.options).then((optionKey) => {
        if (request === lookup) setLastUsed(optionKey === null ? null : { targetKey, optionKey });
      });
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === LAST_RELEASE_KEY || event.key === null) refresh();
    };
    refresh();
    window.addEventListener(LAST_RELEASE_CHANGE, refresh);
    window.addEventListener('storage', onStorage);
    return () => {
      lookup++;
      window.removeEventListener(LAST_RELEASE_CHANGE, refresh);
      window.removeEventListener('storage', onStorage);
    };
  }, [state.options, targetKey]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const lastUsedKey = lastUsed?.targetKey === targetKey ? lastUsed.optionKey : null;
  const orderedState = useMemo(() => {
    const index = state.options.findIndex((option) => option.key === lastUsedKey);
    if (index <= 0) return state;
    const options = [state.options[index], ...state.options.slice(0, index), ...state.options.slice(index + 1)];
    return { ...state, options };
  }, [state, lastUsedKey]);
  return { state: orderedState, retry, lastUsedKey };
}
