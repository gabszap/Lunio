import React, { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Play, Check, AlertCircle, ListPlus, MoreHorizontal, X } from 'lucide-react';
import type { CatalogEpisode } from '../lib/catalog';
import { episodeTag, seasonOrder, useWatchedEpisodes } from '../lib/catalog';
import type { CatalogSeriesContext } from '../types/media';
import { loadAddons, type VideoAddon } from '../lib/addons';
import type { StreamOption, StreamTarget } from '../lib/streams';
import { playabilityLabel, playabilityReasonText } from '../lib/streamPlayability';
import { useStreams } from './catalog/useStreams';
import { LastUsedReleaseBadge } from './catalog/StreamList';
import { Badge, IconButton, Spinner, cx, useDismiss } from './ui';
import { reducedMotion, useGsap } from './motion';
import { t } from '../lib/i18n';
import { discordManager } from '../lib/discord';
import { findEquivalentEpisodeRelease } from '../lib/lastUsedRelease';

interface EpisodesOverlayProps {
  seriesContext: CatalogSeriesContext;
  open: boolean;
  onClose: () => void;
  /** Botão que abre o overlay: um clique nele não conta como "fora" (senão o mousedown fecha e o click reabre). */
  toggleRef?: React.RefObject<HTMLElement | null>;
  onSelectEpisodeStream: (episode: CatalogEpisode, stream: StreamOption) => void;
  onQueueEpisodeStream?: (episode: CatalogEpisode, stream: StreamOption) => Promise<string | null>;
  queuedEpisodeIds?: ReadonlySet<string>;
  /** Episódio a tocar ao abrir pelo cartão "Próximo episódio". */
  initialTargetEpisode?: CatalogEpisode | null;
  isViewer?: boolean;
}

const BADGE_TONE: Record<'ok' | 'maybe' | 'no', string> = {
  ok: 'text-lu-text',
  maybe: 'text-lu-muted',
  no: 'text-lu-muted opacity-70',
};

type EpisodeAction = 'play' | 'queue';

interface EpisodeNavigation {
  episode: CatalogEpisode;
  direction: 'direct' | 'forward' | 'back' | 'queued';
  action: EpisodeAction;
  releaseMatch?: { profile: string; currentEpisodeId: string };
}

interface EpisodeMenuAnchor {
  episode: CatalogEpisode;
  trigger: HTMLButtonElement;
  point?: { x: number; y: number };
}

const EPISODE_VIEW = 'col-start-1 row-start-1 flex flex-col gap-3 min-w-0 min-h-0 overflow-hidden';
const THUMBNAIL_STATUS = 'flex items-center gap-1 font-bold text-white bg-lu-accent/90 rounded-full shadow';

function EpisodesHeader({ title, subtitle, onClose }: { title: string; subtitle: string; onClose: () => void }) {
  return (
    <div className="flex items-center justify-between pb-1 flex-none border-b border-lu-border">
      <div className="min-w-0 flex-1">
        <h3 tabIndex={-1} className="m-0 text-[17px] font-bold text-lu-text tracking-tight truncate">{title}</h3>
        <p className="m-0 text-[12px] text-lu-muted truncate">{subtitle}</p>
      </div>
      <IconButton size={36} label={t('Fechar')} onClick={onClose} tone="muted">
        <X size={18} />
      </IconButton>
    </div>
  );
}

function EpisodeActions({ anchor, canQueue, onSelect, onClose }: {
  anchor: EpisodeMenuAnchor;
  canQueue: boolean;
  onSelect: (action: EpisodeAction) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const { trigger, point } = anchor;

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const bounds = menu?.offsetParent?.getBoundingClientRect();
    if (!menu || !bounds) return;
    const button = trigger.getBoundingClientRect();
    const left = point?.x ?? button.right - menu.offsetWidth;
    const below = point?.y ?? button.bottom + 4;
    const above = (point?.y ?? button.top - 4) - menu.offsetHeight;
    const top = below + menu.offsetHeight <= bounds.bottom - 8 ? below : above;
    menu.style.left = `${Math.max(8, Math.min(left - bounds.left, bounds.width - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(top - bounds.top, bounds.height - menu.offsetHeight - 8))}px`;
    menu.querySelector('button')?.focus({ preventScroll: true });
  }, [trigger, point, canQueue]);

  const itemClass = 'w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-[13px] font-medium text-left text-lu-text hover:bg-white/8 focus-visible:bg-white/8 cursor-pointer';
  return (
    <div
      ref={menuRef}
      id="player-episode-actions"
      role="menu"
      aria-label={t('Opções do episódio')}
      className="absolute z-50 w-44 max-w-[calc(100%-16px)] max-h-[calc(100%-16px)] overflow-auto p-1 rounded-xl bg-lu-elevated border border-lu-border shadow-[0_16px_40px_rgba(0,0,0,0.6)]"
      onKeyDown={(e) => {
        if (e.key === 'Escape' || e.key === 'Tab') {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
          }
          trigger.focus({ preventScroll: true });
          onClose();
          return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const items = Array.from(e.currentTarget.querySelectorAll('button'));
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
          : (current + items.length + (e.key === 'ArrowDown' ? 1 : -1)) % items.length;
        items[next]?.focus();
      }}
    >
      <button type="button" role="menuitem" tabIndex={-1} className={itemClass} onClick={() => onSelect('play')}>
        <Play size={16} className="flex-none text-lu-accent" aria-hidden="true" />
        {t('Tocar agora')}
      </button>
      {canQueue && (
        <button type="button" role="menuitem" tabIndex={-1} className={itemClass} onClick={() => onSelect('queue')}>
          <ListPlus size={16} className="flex-none text-lu-muted" aria-hidden="true" />
          {t('Adicionar à fila')}
        </button>
      )}
    </div>
  );
}

export const EpisodesOverlay: React.FC<EpisodesOverlayProps> = ({
  seriesContext,
  open,
  onClose,
  toggleRef,
  onSelectEpisodeStream,
  onQueueEpisodeStream,
  queuedEpisodeIds,
  initialTargetEpisode = null,
  isViewer = false,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sourcesRef = useRef<HTMLDivElement>(null);
  const gsap = useGsap();
  useDismiss(open, onClose, containerRef, toggleRef);

  const [selectedSeason, setSelectedSeason] = useState<number>(seriesContext.season || 1);
  const [episodeMenu, setEpisodeMenu] = useState<EpisodeMenuAnchor | null>(null);
  const [navigation, setNavigation] = useState<EpisodeNavigation | null>(null);
  const targetEpisode = navigation?.episode ?? null;
  const showingSources = navigation?.direction === 'direct' || navigation?.direction === 'forward';
  const queueAction = navigation?.action === 'queue';
  const [queueFeedback, setQueueFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const queueAttempt = useRef<symbol | null>(null);
  const [queueing, setQueueing] = useState(false);
  const [addons, setAddons] = useState<VideoAddon[]>([]);
  const { isWatched } = useWatchedEpisodes();

  useLayoutEffect(() => {
    setQueueing(false);
    return () => { queueAttempt.current = null; };
  }, [open, initialTargetEpisode]);

  // Sincroniza temporada ativa com o episódio em reprodução
  useEffect(() => {
    if (seriesContext.season) {
      setSelectedSeason(seriesContext.season);
    }
  }, [seriesContext.season, seriesContext.currentEpisodeId]);

  const seasons = useMemo(
    () => seasonOrder(seriesContext.episodes.map((e) => e.season)),
    [seriesContext.episodes],
  );

  const seasonEpisodes = useMemo(
    () => seriesContext.episodes.filter((e) => e.season === selectedSeason),
    [seriesContext.episodes, selectedSeason],
  );

  const streamTarget: StreamTarget | null = useMemo(() => {
    if (!targetEpisode) return null;
    return {
      type: seriesContext.seriesType === 'anime' ? 'anime' : 'series',
      videoId: targetEpisode.id,
      seriesId: seriesContext.seriesId,
      season: targetEpisode.season,
      episode: targetEpisode.episode,
    };
  }, [targetEpisode, seriesContext]);

  const { state: streamsState, retry, lastUsedKey } = useStreams(addons, streamTarget);
  const inDiscord = discordManager.isDiscordActivity();
  const releaseMatch = navigation?.releaseMatch;
  const matchingRelease = Boolean(releaseMatch && releaseMatch.currentEpisodeId === seriesContext.currentEpisodeId &&
    releaseMatch.profile === seriesContext.releaseProfile && addons.length && !inDiscord && !isViewer);

  useLayoutEffect(() => {
    if (!open || !navigation || navigation.direction === 'direct') return;
    const forward = navigation.direction === 'forward';
    const incoming = forward ? sourcesRef.current : listRef.current;
    const outgoing = forward ? listRef.current : sourcesRef.current;
    if (!incoming || !outgoing) return;

    const card = forward ? null : incoming.querySelector<HTMLElement>(
      `[data-episode-id="${CSS.escape(navigation.episode.id)}"]`,
    );
    (card ?? incoming.querySelector('h3'))?.focus({ preventScroll: true });

    if (!gsap || reducedMotion()) {
      setNavigation(forward ? { ...navigation, direction: 'direct' } : null);
      return;
    }

    const direction = forward ? 1 : -1;
    const highlight = card?.querySelector('[data-episode-queue-highlight]');
    const context = gsap.context(() => {
      const timeline = gsap.timeline({
        onComplete: () => {
          if (!forward) setNavigation((current) => current === navigation ? null : current);
        },
      })
        .fromTo(outgoing, { x: 0, opacity: 1 }, {
          x: -direction * 52, opacity: 0, duration: 0.19, ease: 'power2.inOut',
          clearProps: 'transform,opacity',
        }, 0)
        .fromTo(incoming, { x: direction * 68, opacity: 0 }, {
          x: 0, opacity: 1, duration: 0.28, ease: 'power2.out', clearProps: 'transform,opacity',
        }, 0.045);

      if (highlight) {
        timeline.fromTo(highlight, { opacity: 0 }, { opacity: 1, duration: 0.13 }, 0.2)
          .to(highlight, { opacity: 0, duration: 0.47, clearProps: 'opacity' });
      }
    }, containerRef);
    return () => context.revert();
  }, [gsap, navigation, open]);

  const selectEpisode = (episode: CatalogEpisode, action: EpisodeAction) => {
    setEpisodeMenu(null);
    setQueueFeedback(null);
    const { releaseProfile, currentEpisodeId } = seriesContext;
    const releaseMatch = releaseProfile ? { profile: releaseProfile, currentEpisodeId } : undefined;
    setNavigation({ episode, direction: 'forward', action, releaseMatch });
  };

  const selectInitialEpisode = useEffectEvent((episode: CatalogEpisode) => {
    setSelectedSeason(episode.season);
    selectEpisode(episode, 'play');
  });

  useEffect(() => {
    if (open) {
      setAddons(loadAddons());
      if (initialTargetEpisode) selectInitialEpisode(initialTargetEpisode);
    } else {
      setEpisodeMenu(null);
      setNavigation(null);
      setQueueFeedback(null);
    }
  }, [open, initialTargetEpisode]);

  const queueEpisode = async (episode: CatalogEpisode, option: StreamOption) => {
    if (!onQueueEpisodeStream || queueAttempt.current) return;
    const attempt = Symbol();
    queueAttempt.current = attempt;
    setQueueing(true);
    setQueueFeedback(null);
    const error = await onQueueEpisodeStream(episode, option).catch(() => t('A sala não confirmou a inclusão na fila.'));
    if (queueAttempt.current !== attempt) return;
    queueAttempt.current = null;
    setQueueing(false);
    setQueueFeedback({ text: error ?? t('Episódio adicionado à fila.'), error: error !== null });
    if (!error) setNavigation({ episode, direction: 'queued', action: 'queue' });
  };

  const selectStream = (episode: CatalogEpisode, option: StreamOption, action: EpisodeAction) => {
    if (isViewer) return;
    if (action === 'queue') {
      void queueEpisode(episode, option);
      return;
    }
    onSelectEpisodeStream(episode, option);
    onClose();
  };

  const applyMatchedRelease = useEffectEvent((request: EpisodeNavigation, option: StreamOption | null) => {
    if (!open || !matchingRelease || navigation !== request) return;
    setNavigation({ ...request, releaseMatch: undefined });
    if (option) selectStream(request.episode, option, request.action);
  });

  useEffect(() => {
    if (!open || !showingSources || !matchingRelease || !navigation?.releaseMatch || streamsState.status !== 'done') return;
    let cancelled = false;
    void findEquivalentEpisodeRelease(navigation.releaseMatch.profile, streamsState.options).then((option) => {
      if (!cancelled) applyMatchedRelease(navigation, option);
    });
    return () => { cancelled = true; };
  }, [matchingRelease, navigation, open, showingSources, streamsState.status, streamsState.options]);

  if (!open) return null;

  return (
    <div
      ref={containerRef}
      id="player-episodes-overlay"
      className={cx(
        'absolute right-3 sm:right-4 top-3 sm:top-4 bottom-16 sm:bottom-20 z-40',
        showingSources ? 'w-[min(580px,calc(100%-24px))]' : 'w-[min(520px,calc(100%-24px))]',
        'transition-[width] duration-200 ease-out motion-reduce:transition-none',
        'rounded-[18px] bg-lu-bg2/96 border border-lu-border-strong shadow-[0_24px_64px_rgba(0,0,0,0.75)]',
        'backdrop-blur-xl p-4 grid grid-cols-1 grid-rows-[minmax(0,1fr)] pointer-events-auto select-none overflow-hidden',
      )}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (episodeMenu && e.target instanceof Element && !e.target.closest('#player-episode-actions, [aria-haspopup="menu"]')) {
          setEpisodeMenu(null);
        }
      }}
    >
      {navigation && targetEpisode && (
        <div key={targetEpisode.id} ref={sourcesRef} data-episodes-view="sources" inert={!showingSources} aria-hidden={!showingSources}
          className={cx(EPISODE_VIEW, !showingSources && 'opacity-0')}>
          <EpisodesHeader
            title={`${episodeTag(targetEpisode.season, targetEpisode.episode)} · ${targetEpisode.title || t('Episódio {v1}', { v1: targetEpisode.episode })}`}
            subtitle={matchingRelease ? t('Buscando o mesmo release…') : queueAction
              ? t('Escolha uma fonte para adicionar à fila')
              : t('Escolha uma fonte para assistir')}
            onClose={onClose}
          />
          {queueing && <p role="status" className="m-0 text-[12px] text-lu-muted">{t('Adicionando à fila…')}</p>}
          {queueFeedback?.error && <p role="alert" className="m-0 text-[12px] text-lu-error">{queueFeedback.text}</p>}
          <button
            type="button"
            onClick={() => {
              queueAttempt.current = null;
              setQueueing(false);
              setQueueFeedback(null);
              setNavigation({ ...navigation, direction: 'back' });
            }}
            className="self-start inline-flex items-center gap-1.5 px-2 py-1 -ml-1 text-[13px] font-medium text-lu-muted hover:text-lu-text rounded-md transition-colors cursor-pointer"
          >
            <ChevronLeft size={16} />
            <span>{t('Voltar aos episódios')}</span>
          </button>

          {inDiscord ? (
            <p className="m-0 text-center text-[13px] text-lu-muted py-6">{t('Os addons não estão disponíveis no Discord. Cole o link do vídeo.')}</p>
          ) : addons.length === 0 ? (
            <p className="m-0 text-center text-[13px] text-lu-muted py-6">{t('Nenhum addon configurado. Adicione um na aba Catálogo.')}</p>
          ) : null}

          {matchingRelease && (
            <button type="button" onClick={() => setNavigation({ ...navigation, releaseMatch: undefined })}
              className="self-start text-[13px] text-lu-accent hover:text-lu-accent-hover cursor-pointer">
              {t('Escolher fonte manualmente')}
            </button>
          )}

          {!inDiscord && addons.length > 0 && (matchingRelease || streamsState.status === 'loading') && (
            <div className="flex-1 flex flex-col items-center justify-center py-8 gap-2">
              <Spinner size={24} className="text-lu-accent" />
              {!matchingRelease && <span className="text-[13px] text-lu-muted">{t('Buscando streams…')}</span>}
            </div>
          )}

          {!matchingRelease && !inDiscord && addons.length > 0 && streamsState.status === 'done' && streamsState.options.length === 0 && (
            <div className="flex-1 flex items-center justify-center">
              <p className="m-0 text-center text-[13px] text-lu-muted py-6">
                {t('Nenhum stream encontrado')}
              </p>
            </div>
          )}

          {!matchingRelease && !inDiscord && addons.length > 0 && streamsState.failedSources > 0 && (
            <div className="flex items-center gap-2 text-[12px] text-lu-muted flex-none">
              <span>{streamsState.failedSources === 1 ? t('1 addon falhou') : t('{n} addons falharam', { n: streamsState.failedSources })}</span>
              <button type="button" onClick={retry} className="text-lu-accent hover:text-lu-accent-hover cursor-pointer">
                {t('Tentar de novo')}
              </button>
            </div>
          )}

          {!matchingRelease && !inDiscord && streamsState.options.length > 0 && (
            <div className="flex-1 flex flex-col gap-2.5 overflow-y-auto overflow-x-hidden custom-scrollbar pr-1">
              {streamsState.options.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  disabled={isViewer || queueing || (queueAction && !onQueueEpisodeStream)}
                  onClick={() => selectStream(targetEpisode, option, navigation.action)}
                  className={cx(
                    'flex items-start gap-3 p-3 rounded-[14px] bg-lu-bg border border-lu-border text-lu-text text-left transition-colors enabled:cursor-pointer enabled:hover:border-lu-accent/50 enabled:hover:bg-lu-surface',
                    option.level === 'no' && 'opacity-70',
                  )}
                >
                  <span className="flex flex-col min-w-0 flex-1 gap-1">
                    <span className="flex items-center gap-2">
                      <span className="text-[11px] text-lu-muted truncate">{option.sourceName}</span>
                      {option.key === lastUsedKey && <LastUsedReleaseBadge />}
                    </span>
                    {option.title && (
                      <span className="text-[13px] font-semibold whitespace-pre-line break-words text-lu-text">
                        {option.title}
                      </span>
                    )}
                    {option.description && (
                      <span className="text-[12px] leading-relaxed text-lu-muted whitespace-pre-line break-words">
                        {option.description}
                      </span>
                    )}
                  </span>
                  <Badge className={cx('flex-none text-[11px] px-2 py-0.5', BADGE_TONE[option.level])}>
                    <span title={option.reasons.map(playabilityReasonText).join('\n') || undefined}>
                      {playabilityLabel(option.level, option.reasons)}
                    </span>
                  </Badge>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div ref={listRef} data-episodes-view="list" inert={showingSources} aria-hidden={showingSources}
        className={cx(EPISODE_VIEW, showingSources && 'opacity-0')}>
          <EpisodesHeader title={t('Episódios')} subtitle={seriesContext.seriesTitle} onClose={onClose} />
          {queueFeedback && !queueFeedback.error && (
            <p role="status" className="m-0 text-[12px] text-lu-success">{queueFeedback.text}</p>
          )}
          {isViewer && (
            <div className="flex items-center gap-2 p-2 rounded-lg bg-lu-tint/50 text-[12px] text-lu-accent flex-none">
              <AlertCircle size={15} className="flex-none" />
              <span>{t('Apenas o Host pode trocar o episódio da sala')}</span>
            </div>
          )}

          {/* Bolinhas das temporadas: S1 S2 S3... */}
          {seasons.length > 0 && (
            <div className="flex items-center gap-2 overflow-x-auto no-scrollbar py-1 flex-none">
              {seasons.map((s) => {
                const isSelected = s === selectedSeason;
                const label = s === 0 ? 'S0' : `S${s}`;
                const fullLabel = s === 0 ? t('Especiais') : t('Temporada {s}', { s });
                return (
                  <button
                    key={s}
                    type="button"
                    title={fullLabel}
                    aria-label={fullLabel}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedSeason(s)}
                    className={cx(
                      'min-w-[42px] h-9 px-2 rounded-full flex items-center justify-center font-bold text-[13px] transition-all cursor-pointer flex-none',
                      isSelected
                        ? 'bg-lu-accent text-lu-bg shadow-md scale-105'
                        : 'bg-white/6 hover:bg-white/12 text-lu-muted hover:text-lu-text border border-white/5',
                    )}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}

          {/* Lista de episódios compacta e espaçosa para mostrar mais episódios de uma vez */}
          <div className="flex-1 overflow-y-auto overflow-x-hidden custom-scrollbar flex flex-col gap-1.5 pr-1 min-h-0"
            onScroll={() => setEpisodeMenu(null)}>
            {seasonEpisodes.map((ep) => {
              const isCurrent = ep.id === seriesContext.currentEpisodeId;
              const isQueued = queuedEpisodeIds?.has(ep.id);
              const watched = isWatched(ep.id);
              const menuOpen = episodeMenu?.episode.id === ep.id;
              return (
                <div
                  key={ep.id}
                  onContextMenu={(e) => {
                    const trigger = e.currentTarget.querySelector<HTMLButtonElement>('[data-episode-id]:enabled');
                    if (!trigger) return;
                    e.preventDefault();
                    setEpisodeMenu({ episode: ep, trigger, point: { x: e.clientX, y: e.clientY } });
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
                    if (!(e.target instanceof HTMLButtonElement) || e.target.disabled) return;
                    e.preventDefault();
                    setEpisodeMenu({ episode: ep, trigger: e.target });
                  }}
                  className={cx(
                    'relative w-full flex items-center rounded-[12px] transition-colors group',
                    isCurrent
                      ? 'bg-lu-tint/70 border border-lu-accent/40 text-lu-text'
                      : 'bg-white/[0.03] hover:bg-white/8 text-lu-text border border-white/5',
                  )}
                >
                  <button type="button" data-episode-id={ep.id} disabled={isViewer}
                    aria-haspopup={!isViewer ? 'menu' : undefined} aria-expanded={!isViewer ? menuOpen : undefined}
                    aria-controls={menuOpen ? 'player-episode-actions' : undefined}
                    onClick={(e) => setEpisodeMenu(menuOpen ? null : { episode: ep, trigger: e.currentTarget })}
                    className="flex flex-1 items-center gap-3 p-2 min-w-0 rounded-[inherit] text-left cursor-pointer disabled:cursor-default">
                    {navigation?.direction === 'queued' && navigation.episode.id === ep.id && (
                      <span data-episode-queue-highlight aria-hidden="true"
                        className="absolute inset-0 rounded-[inherit] border border-lu-success/70 bg-lu-success/10 opacity-0 pointer-events-none" />
                    )}
                    {/* Thumbnail do episódio 16:9 compacta (96x54) */}
                    <span data-episode-thumbnail className="relative w-24 h-[54px] min-w-[96px] max-w-[96px] min-h-[54px] max-h-[54px] shrink-0 rounded-[8px] overflow-hidden bg-lu-bg border border-white/10">
                      {ep.thumbnail ? (
                        <img
                          src={ep.thumbnail}
                          alt=""
                          loading="lazy"
                          className={cx('w-full h-full object-cover block transition-opacity', isCurrent && 'brightness-75')}
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                        />
                      ) : (
                        <span className="w-full h-full flex items-center justify-center bg-lu-bg text-lu-disabled font-bold text-[11px]">
                          {episodeTag(ep.season, ep.episode)}
                        </span>
                      )}

                      {(isCurrent || isQueued || watched) && (
                        <span className="absolute inset-0 bg-lu-video/40 flex flex-col items-center justify-center gap-1 pointer-events-none">
                          {isCurrent && (
                            <span className={cx(THUMBNAIL_STATUS, 'px-1.5 py-0.5 text-[10px]')}>
                              <Play size={9} className="fill-current" aria-hidden="true" />
                              {t('Tocando')}
                            </span>
                          )}
                          {isQueued && (
                            <span className={cx(THUMBNAIL_STATUS, 'px-2.5 py-1 text-xs/4')}>
                              <ListPlus size={13} aria-hidden="true" />
                              {t('Na fila')}
                            </span>
                          )}
                        </span>
                      )}
                      {!isCurrent && watched && (
                        <span
                          title={t('Assistido')}
                          className="absolute top-1 right-1 z-10 flex items-center justify-center w-5 h-5 rounded-full bg-lu-bg/90 border border-lu-accent/50 text-lu-accent shadow pointer-events-none"
                        >
                          <Check size={12} strokeWidth={2.5} />
                        </span>
                      )}
                    </span>

                    {/* Informações: Número, título e data */}
                    <span className="flex flex-col gap-0.5 min-w-0 flex-1 overflow-hidden justify-center">
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[13px] font-bold text-lu-accent shrink-0">
                          {ep.episode}.
                        </span>
                        <span className="text-[13px] font-semibold truncate text-lu-text group-hover:text-lu-accent-hover transition-colors">
                          {ep.title || t('Episódio {v1}', { v1: ep.episode })}
                        </span>
                      </span>

                      <span className="flex items-center gap-1.5 text-[11px] text-lu-muted truncate">
                        <span>{episodeTag(ep.season, ep.episode)}</span>
                        {ep.released && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{new Date(ep.released).toLocaleDateString('pt-BR')}</span>
                          </>
                        )}
                        {watched && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-lu-accent font-medium">{t('Assistido')}</span>
                          </>
                        )}
                      </span>

                      {ep.overview && (
                        <span className="text-[11px] text-lu-muted truncate leading-tight mt-0.5">
                          {ep.overview}
                        </span>
                      )}
                    </span>
                  </button>
                  {!isViewer && (
                    <IconButton size={40} tone="muted" className="mr-1.5" label={t('Opções do episódio')}
                      active={menuOpen} aria-haspopup="menu" aria-expanded={menuOpen}
                      aria-controls={menuOpen ? 'player-episode-actions' : undefined}
                      onClick={(e) => setEpisodeMenu(menuOpen ? null : { episode: ep, trigger: e.currentTarget })}>
                      <MoreHorizontal size={19} aria-hidden="true" />
                    </IconButton>
                  )}
                </div>
              );
            })}
          </div>
      </div>
      {!isViewer && !showingSources && episodeMenu && (
        <EpisodeActions anchor={episodeMenu} canQueue={!!onQueueEpisodeStream}
          onClose={() => setEpisodeMenu(null)} onSelect={(action) => selectEpisode(episodeMenu.episode, action)} />
      )}
    </div>
  );
};
