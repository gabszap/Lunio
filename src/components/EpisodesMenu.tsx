import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Play, Check, AlertCircle, ListPlus, X } from 'lucide-react';
import type { CatalogEpisode } from '../lib/catalog';
import { episodeTag, seasonOrder, useWatchedEpisodes } from '../lib/catalog';
import type { CatalogSeriesContext } from '../types/media';
import { loadAddons, type VideoAddon } from '../lib/addons';
import type { StreamOption, StreamTarget } from '../lib/streams';
import { playabilityLabel, playabilityReasonText } from '../lib/streamPlayability';
import { useStreams } from './catalog/useStreams';
import { LastUsedReleaseBadge } from './catalog/StreamList';
import { Badge, GhostButton, IconButton, PrimaryButton, Spinner, cx, useDismiss } from './ui';
import { t } from '../lib/i18n';
import { discordManager } from '../lib/discord';

interface EpisodesOverlayProps {
  seriesContext: CatalogSeriesContext;
  open: boolean;
  onClose: () => void;
  /** Botão que abre o overlay: um clique nele não conta como "fora" (senão o mousedown fecha e o click reabre). */
  toggleRef?: React.RefObject<HTMLElement | null>;
  onSelectEpisodeStream: (episode: CatalogEpisode, stream: StreamOption) => void;
  onQueueEpisodeStream?: (episode: CatalogEpisode, stream: StreamOption) => Promise<string | null>;
  /** Quando definido ao abrir, já pula direto para as fontes deste episódio (ex.: cartão "Próximo episódio"). */
  initialTargetEpisode?: CatalogEpisode | null;
  isViewer?: boolean;
}

const BADGE_TONE: Record<'ok' | 'maybe' | 'no', string> = {
  ok: 'text-lu-text',
  maybe: 'text-lu-muted',
  no: 'text-lu-muted opacity-70',
};

interface EpisodeNavigation {
  episode: CatalogEpisode;
  direction: 'direct' | 'forward' | 'back';
}

const EPISODE_VIEW = 'col-start-1 row-start-1 flex flex-col gap-3 min-w-0 min-h-0 overflow-hidden';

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

export const EpisodesOverlay: React.FC<EpisodesOverlayProps> = ({
  seriesContext,
  open,
  onClose,
  toggleRef,
  onSelectEpisodeStream,
  onQueueEpisodeStream,
  initialTargetEpisode = null,
  isViewer = false,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sourcesRef = useRef<HTMLDivElement>(null);
  useDismiss(open, onClose, containerRef, toggleRef);

  const [selectedSeason, setSelectedSeason] = useState<number>(seriesContext.season || 1);
  const [navigation, setNavigation] = useState<EpisodeNavigation | null>(
    initialTargetEpisode ? { episode: initialTargetEpisode, direction: 'direct' } : null,
  );
  const targetEpisode = navigation?.episode ?? null;
  const showingSources = navigation?.direction === 'direct' || navigation?.direction === 'forward';
  const [queueFeedback, setQueueFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const queueAttempt = useRef<symbol | null>(null);
  const [queueingKey, setQueueingKey] = useState<string | null>(null);
  const [addons, setAddons] = useState<VideoAddon[]>([]);
  const { isWatched } = useWatchedEpisodes();

  useLayoutEffect(() => {
    setQueueingKey(null);
    return () => { queueAttempt.current = null; };
  }, [open, initialTargetEpisode]);

  // Carrega os addons ao abrir
  useEffect(() => {
    if (open) {
      setAddons(loadAddons());
      if (initialTargetEpisode) {
        setSelectedSeason(initialTargetEpisode.season);
        setNavigation({ episode: initialTargetEpisode, direction: 'direct' });
      }
    } else {
      setNavigation(null);
      setQueueFeedback(null);
    }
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

  useLayoutEffect(() => {
    if (!open || !navigation || navigation.direction === 'direct') return;
    const forward = navigation.direction === 'forward';
    const incoming = forward ? sourcesRef.current : listRef.current;
    if (!incoming) return;

    const card = forward ? null : incoming.querySelector<HTMLElement>(
      `[data-episode-id="${CSS.escape(navigation.episode.id)}"]`,
    );
    (card ?? incoming.querySelector('h3'))?.focus({ preventScroll: true });

    setNavigation(forward ? { episode: navigation.episode, direction: 'direct' } : null);
  }, [navigation, open]);

  if (!open) return null;

  const selectEpisode = (episode: CatalogEpisode) => {
    setQueueFeedback(null);
    setNavigation({ episode, direction: 'forward' });
  };

  const queueEpisode = async (episode: CatalogEpisode, option: StreamOption) => {
    if (!onQueueEpisodeStream || queueAttempt.current) return;
    const attempt = Symbol();
    queueAttempt.current = attempt;
    setQueueingKey(option.key);
    setQueueFeedback(null);
    const error = await onQueueEpisodeStream(episode, option).catch(() => t('A sala não confirmou a inclusão na fila.'));
    if (queueAttempt.current !== attempt) return;
    queueAttempt.current = null;
    setQueueingKey(null);
    setQueueFeedback({ text: error ?? t('Episódio adicionado à fila.'), error: error !== null });
    if (!error) setNavigation({ episode, direction: 'back' });
  };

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
    >
      {showingSources && targetEpisode && (
        <div key={targetEpisode.id} ref={sourcesRef} data-episodes-view="sources" className={EPISODE_VIEW}>
          <EpisodesHeader
            title={`${episodeTag(targetEpisode.season, targetEpisode.episode)} · ${targetEpisode.title || t('Episódio {v1}', { v1: targetEpisode.episode })}`}
            subtitle={t('Escolha uma fonte para assistir')}
            onClose={onClose}
          />
          {queueFeedback?.error && <p role="alert" className="m-0 text-[12px] text-lu-error">{queueFeedback.text}</p>}
          <button
            type="button"
            onClick={() => {
              queueAttempt.current = null;
              setQueueingKey(null);
              setQueueFeedback(null);
              setNavigation({ episode: targetEpisode, direction: 'back' });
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

          {!inDiscord && addons.length > 0 && streamsState.status === 'loading' && (
            <div className="flex-1 flex flex-col items-center justify-center py-8 gap-2">
              <Spinner size={24} className="text-lu-accent" />
              <span className="text-[13px] text-lu-muted">{t('Buscando streams…')}</span>
            </div>
          )}

          {!inDiscord && addons.length > 0 && streamsState.status === 'done' && streamsState.options.length === 0 && (
            <div className="flex-1 flex items-center justify-center">
              <p className="m-0 text-center text-[13px] text-lu-muted py-6">
                {t('Nenhum stream encontrado')}
              </p>
            </div>
          )}

          {!inDiscord && addons.length > 0 && streamsState.failedSources > 0 && (
            <div className="flex items-center gap-2 text-[12px] text-lu-muted flex-none">
              <span>{streamsState.failedSources === 1 ? t('1 addon falhou') : t('{n} addons falharam', { n: streamsState.failedSources })}</span>
              <button type="button" onClick={retry} className="text-lu-accent hover:text-lu-accent-hover cursor-pointer">
                {t('Tentar de novo')}
              </button>
            </div>
          )}

          {!inDiscord && streamsState.options.length > 0 && (
            <div className="flex-1 flex flex-col gap-2.5 overflow-y-auto overflow-x-hidden custom-scrollbar pr-1">
              {streamsState.options.map((option) => (
                <div
                  key={option.key}
                  className={cx(
                    'flex flex-col gap-3 p-3 rounded-[14px] bg-lu-bg border border-lu-border text-lu-text',
                    option.level === 'no' && 'opacity-70',
                  )}
                >
                  <div className="flex items-start gap-3">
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
                  </div>
                  {!isViewer && (
                    <div className="flex flex-wrap justify-end gap-2">
                      {onQueueEpisodeStream && (
                        <GhostButton type="button" className="!h-8 !px-2.5 gap-1.5"
                          disabled={queueingKey !== null}
                          onClick={() => void queueEpisode(targetEpisode, option)}>
                          <ListPlus size={15} aria-hidden="true" />
                          {queueingKey === option.key ? t('Adicionando à fila…') : t('Adicionar à fila')}
                        </GhostButton>
                      )}
                      <PrimaryButton type="button" className="!h-8 !px-2.5 gap-1.5" onClick={() => {
                        onSelectEpisodeStream(targetEpisode, option);
                        onClose();
                      }}>
                        <Play size={14} aria-hidden="true" />
                        {t('Tocar agora')}
                      </PrimaryButton>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <div ref={listRef} data-episodes-view="list" inert={showingSources}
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
          <div className="flex-1 overflow-y-auto overflow-x-hidden custom-scrollbar flex flex-col gap-1.5 pr-1 min-h-0">
            {seasonEpisodes.map((ep) => {
              const isCurrent = ep.id === seriesContext.currentEpisodeId;
              const watched = isWatched(ep.id);
              return (
                <div
                  key={ep.id}
                  data-episode-id={ep.id}
                  role="button"
                  tabIndex={isViewer ? -1 : 0}
                  aria-disabled={isViewer}
                  onClick={() => {
                    if (isViewer) return;
                    selectEpisode(ep);
                  }}
                  onKeyDown={(e) => {
                    if (isViewer) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      // Sem isto o Espaço também chegaria aos atalhos do player (play/pause)
                      e.preventDefault();
                      e.stopPropagation();
                      selectEpisode(ep);
                    }
                  }}
                  className={cx(
                    'w-full flex items-center gap-3 p-2 rounded-[12px] text-left transition-all group select-none',
                    isViewer ? 'cursor-default' : 'cursor-pointer',
                    isCurrent
                      ? 'bg-lu-tint/70 border border-lu-accent/40 text-lu-text'
                      : 'bg-white/[0.03] hover:bg-white/8 text-lu-text border border-white/5',
                  )}
                >
                  {/* Thumbnail do episódio 16:9 compacta (96x54) */}
                  <div className="relative w-24 h-[54px] min-w-[96px] max-w-[96px] min-h-[54px] max-h-[54px] shrink-0 rounded-[8px] overflow-hidden bg-lu-bg border border-white/10">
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
                      <div className="w-full h-full flex items-center justify-center bg-lu-bg text-lu-disabled font-bold text-[11px]">
                        {episodeTag(ep.season, ep.episode)}
                      </div>
                    )}

                    {isCurrent ? (
                      <span className="absolute inset-0 bg-lu-video/40 flex items-center justify-center pointer-events-none">
                        <span className="flex items-center gap-1 text-[10px] font-bold text-white bg-lu-accent/90 px-1.5 py-0.5 rounded-full shadow">
                          <Play size={9} className="fill-current" />
                          <span>{t('Tocando')}</span>
                        </span>
                      </span>
                    ) : watched ? (
                      <span
                        title={t('Assistido')}
                        className="absolute top-1 right-1 z-10 flex items-center justify-center w-5 h-5 rounded-full bg-lu-bg/90 border border-lu-accent/50 text-lu-accent shadow pointer-events-none"
                      >
                        <Check size={12} strokeWidth={2.5} />
                      </span>
                    ) : null}
                  </div>

                  {/* Informações: Número, título e data */}
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1 overflow-hidden justify-center">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[13px] font-bold text-lu-accent shrink-0">
                        {ep.episode}.
                      </span>
                      <span className="text-[13px] font-semibold truncate text-lu-text group-hover:text-lu-accent-hover transition-colors">
                        {ep.title || t('Episódio {v1}', { v1: ep.episode })}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 text-[11px] text-lu-muted truncate">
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
                    </div>

                    {ep.overview && (
                      <p className="m-0 text-[11px] text-lu-muted truncate leading-tight mt-0.5">
                        {ep.overview}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
      </div>
    </div>
  );
};
