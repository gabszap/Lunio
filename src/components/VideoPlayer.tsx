import React, { useCallback, useRef, useState, useEffect, useLayoutEffect } from 'react';
import {
  MediaPlayer,
  MediaProvider,
  isHLSProvider,
  type MediaProviderInstance,
  Captions,
  type MediaPlayerInstance,
} from '@vidstack/react';
import '@vidstack/react/player/styles/base.css';

import { Play, X } from 'lucide-react';
import { MediaSource, Chapter, SubtitleTrack, AudioTrackOption, VideoInfo, CatalogSeriesContext, CatalogPlaybackRef } from '../types/media';
import { episodeTag, type CatalogEpisode } from '../lib/catalog';
import type { StreamOption } from '../lib/streams';
import { PlayerControls } from './PlayerControls';
import type { VideoQualityOption } from './SettingsMenu';
import type { PlaylistItem, RoomMedia, RoomState } from '../types/sync';
import { MemberGrid } from './room/MemberGrid';
import { audioBoost } from '../lib/audioBoost';
import { getYouTubeId } from '../lib/media';
import { normalizeChapters, getCurrentChapter, getSkippableChapter, shouldShowNextEpisodePrompt } from '../lib/chapters';
import { useSkipVote } from './player/useSkipVote';
import { logger } from '../lib/logger';
import { t } from '../lib/i18n';
import { formatTime } from '../lib/chapters';
import { syncManager } from '../lib/sync';
import { subtitleManager } from '../lib/subtitles';
import {
  BufferingOverlay,
  ReconnectingBanner,
  ChatToasts,
  HostPausedOverlay,
  PlaybackErrorOverlay,
  PlayerToasts,
  ResumePrompt,
  CodecNotice,
  RoundedCornersFrame,
  SkipChapterButton,
  SubtitleFailurePrompt,
  SubtitlePreparingBadge,
} from './player/overlays';
import { useAlternateAudio } from './player/useAlternateAudio';
import { useControlsVisibility } from './player/useControlsVisibility';
import { useFullscreen, usePictureInPicture } from './player/useFullscreen';
import { useMediaInspection } from './player/useMediaInspection';
import { useCatalogHeading } from './player/useCatalogHeading';
import { useVideoCodecNotice } from './player/useVideoCodecNotice';
import { useDiscordPresence } from './player/useDiscordPresence';
import { useNativeVideoEvents } from './player/useNativeVideoEvents';
import { usePlaybackControls, type PlayerSeek } from './player/usePlaybackControls';
import { usePlaybackReadiness } from './player/usePlaybackReadiness';
import { usePlayerEventHandlers } from './player/usePlayerEventHandlers';
import { usePlayerPrefs } from './player/usePlayerPrefs';
import { usePlayerShortcuts } from './player/usePlayerShortcuts';
import { useRoomSync } from './player/useRoomSync';
import { useSubtitles } from './player/useSubtitles';
import { ScreenStage } from './player/ScreenShare';
import { useScreenShare } from './player/ScreenShareContext';
import { VideoStatsOverlay } from './player/VideoStatsOverlay';

export type { AspectMode } from './player/usePlayerPrefs';

interface VideoPlayerProps {
  source: MediaSource;
  title?: string;
  catalogTitle?: string;
  catalog?: CatalogPlaybackRef;
  chapters?: Chapter[];
  subtitles?: SubtitleTrack[];
  audioTracks?: AudioTrackOption[];
  autoPlay?: boolean;
  onMediaChangeRequested?: (media: RoomMedia) => void;
  onOpenRoomLobby?: () => void;
  isWatchPartyOpen?: boolean;
  onToggleWatchParty?: () => void;
  onCloseWatchParty?: () => void;
  /** Volta para a Home (botão "Voltar" no topo do player). */
  onBack?: () => void;
  /** Abre o modal "Adicionar legenda". */
  onAddSubtitle?: () => void;
  /** Estado vazio: "Escolher um vídeo". */
  onChooseVideo?: () => void;
  /** Botão "Sair" do painel da Watch Party. */
  onLeaveRoom?: () => void;
  /** Host: toca um item da fila (tira da fila e carrega o vídeo). Também é chamado sozinho quando o vídeo acaba. */
  onPlayPlaylistItem?: (item: PlaylistItem) => void;
  seriesContext?: CatalogSeriesContext | null;
  onSelectEpisodeStream?: (episode: CatalogEpisode, stream: StreamOption) => void;
  onQueueEpisodeStream?: (episode: CatalogEpisode, stream: StreamOption) => Promise<string | null>;
  /** Estado ao vivo da sala (para renderizar Telas 2 e 4 sem vídeo). */
  roomState?: RoomState | null;
  onSelectMember?: (memberId: string) => void;
  /** Barra lateral renderizada dentro do elemento :fullscreen. */
  fullscreenSidebar?: React.ReactNode;
}

/** O alvo de tela cheia e a transmissão sobrevivem à troca do vídeo da sala. */
export const VideoPlayer: React.FC<VideoPlayerProps> = ({ fullscreenSidebar, ...playbackProps }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const { liveActive } = useScreenShare();
  const fullscreen = useFullscreen(containerRef, playbackProps.onCloseWatchParty);
  const { isFullscreen, handleFullscreenToggle } = fullscreen;
  const windowFullscreen = isFullscreen && !document.fullscreenElement;
  const hasSource = Boolean(playbackProps.source.src?.trim());

  return (
    <div
      ref={containerRef}
      data-room-player-stage
      className={windowFullscreen
        ? 'fixed inset-0 z-50 w-screen h-screen max-w-none max-h-none window-fullscreen bg-black overflow-hidden'
        : 'relative w-full h-full min-h-0 overflow-hidden'}
    >
      <VideoPlayback key={JSON.stringify([playbackProps.source.src, playbackProps.catalog?.episode?.videoId])} {...playbackProps} fullscreen={fullscreen} />
      <ScreenStage isFullscreen={isFullscreen} onFullscreenToggle={handleFullscreenToggle} />
      <div data-source-expansion aria-hidden="true" className="pointer-events-none absolute inset-0 z-30 overflow-hidden" />
      {/* A moldura pinta os cantos sem recortar o vídeo com ASS no Chromium. */}
      {(hasSource || liveActive) && !isFullscreen && <RoundedCornersFrame />}
      {isFullscreen && fullscreenSidebar}
    </div>
  );
};

/**
 * Player de vídeo do Lunio. Aqui fica só a composição: o estado compartilhado, a ordem dos hooks (em ./player/*) e a renderização.
 *  - useRoomSync: sala (play/pause/seek/rate do Host, drift do espectador, chat)
 *  - useAlternateAudio: URL do stream e troca de dublagem (remux)
 *  - useSubtitles / useMediaInspection: faixas, ranking e gating de legenda
 *  - usePlaybackControls / usePlayerShortcuts / useControlsVisibility / useFullscreen: interação
 */
const VideoPlayback: React.FC<VideoPlayerProps & { fullscreen: ReturnType<typeof useFullscreen> }> = ({
  source,
  title,
  catalogTitle,
  catalog,
  chapters: initialChapters = [],
  subtitles: initialSubtitles = [],
  audioTracks: initialAudioTracks = [],
  autoPlay = false,
  onMediaChangeRequested,
  onOpenRoomLobby,
  isWatchPartyOpen: propIsWatchPartyOpen,
  onToggleWatchParty,
  onCloseWatchParty,
  onBack,
  onAddSubtitle,
  onChooseVideo,
  onLeaveRoom,
  onPlayPlaylistItem,
  seriesContext,
  onSelectEpisodeStream,
  onQueueEpisodeStream,
  roomState,
  onSelectMember,
  fullscreen,
}) => {
  const catalogEpisodeId = catalog?.episode?.videoId;
  const playerRef = useRef<MediaPlayerInstance>(null);
  const mediaProviderRef = useRef<MediaProviderInstance>(null);
  const providerReadyRef = useRef<boolean>(false);
  const isSwitchingAudioRef = useRef<boolean>(false);
  const audioOffsetRef = useRef<number>(0);
  const totalDurationRef = useRef<number>(0);
  const wasPlayingBeforeAudioSwitchRef = useRef<boolean>(true);
  const wasPlayingBeforeSeekRef = useRef<boolean>(false);
  const pendingPlayRef = useRef<boolean>(false);
  const lastKnownTimeRef = useRef<number>(0);
  const isExplicitSeekingRef = useRef<boolean>(false);
  const handleSeekRef = useRef<PlayerSeek>(() => {});
  const currentChapterRef = useRef<Chapter | null>(null);

  // Playback error diagnostics
  const [playbackError, setPlaybackError] = useState<{
    title: string;
    message: string;
    hint: string;
    code?: number;
  } | null>(null);

  // Player state
  const [paused, setPaused] = useState<boolean>(true);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [buffered, setBuffered] = useState<number>(0);
  const [bufferedRanges, setBufferedRanges] = useState<{ start: number; end: number }[]>([]);
  const [mediaTitle, setMediaTitle] = useState<string>(title || '');
  const catalogHeading = useCatalogHeading(title, catalogTitle);
  const [parsedMetadata, setParsedMetadata] = useState<any>(null);
  const [isBuffering, setIsBuffering] = useState<boolean>(false);
  const [volume, setVolume] = useState<number>(() => {
    const saved = localStorage.getItem('vidstack_player_volume');
    return saved !== null ? Math.min(1, Math.max(0, parseFloat(saved))) : 0.75;
  });
  const [muted, setMuted] = useState<boolean>(() => {
    return localStorage.getItem('vidstack_player_muted') === 'true';
  });
  const [playbackRate, setPlaybackRate] = useState<number>(() => {
    const saved = localStorage.getItem('vidstack_player_rate');
    return saved !== null ? parseFloat(saved) : 1.0;
  });
  const [canPip, setCanPip] = useState<boolean>(false);
  // Prompt flutuante para retomar reprodução do momento anterior
  const [resumePrompt, setResumePrompt] = useState<{ time: number; formatted: string } | null>(null);
  const [nextEpisodeTarget, setNextEpisodeTarget] = useState<CatalogEpisode | null>(null);
  const [dismissedNextFor, setDismissedNextFor] = useState<string | null>(null);
  const [liveResolution, setLiveResolution] = useState<string | null>(null);
  const [videoQualities, setVideoQualities] = useState<VideoQualityOption[]>([]);
  const [autoQuality, setAutoQuality] = useState<boolean>(true);

  const hasSource = Boolean(source.src && source.src.trim());

  // Preferências locais, tela cheia e legendas
  const prefs = usePlayerPrefs();
  const screenShare = useScreenShare();
  const { liveActive, liveFocused } = screenShare;
  const audioState = useRef({ muted, liveFocused });
  audioState.current = { muted, liveFocused };
  const syncPlayerMute = useCallback(() => {
    const player = playerRef.current;
    if (!player) return;
    const videoEl = player.el?.querySelector('video') ?? null;
    const state = audioState.current;
    player.muted = state.muted || (state.liveFocused && !audioBoost.isAttached(videoEl));
  }, []);
  // O vídeo segue sincronizado na miniatura. Só a fonte em foco tem som.
  useLayoutEffect(() => {
    audioBoost.setOutputMuted(muted || liveFocused);
    syncPlayerMute();
  }, [muted, liveFocused, syncPlayerMute]);
  useLayoutEffect(() => () => audioBoost.attachToElement(null), []);
  useLayoutEffect(() => {
    playerRef.current?.el?.toggleAttribute('data-fullscreen', fullscreen.isFullscreen);
  }, [fullscreen.isFullscreen]);
  useEffect(() => {
    if (!hasSource) return;
    const frame = requestAnimationFrame(() => subtitleManager.resize());
    return () => cancelAnimationFrame(frame);
  }, [hasSource, liveFocused]);
  const { isPip, handlePipToggle } = usePictureInPicture(playerRef);
  const subs = useSubtitles({ playerRef, audioOffsetRef, setPaused, initialSubtitles });
  const { detectedSubtitles, readiness, setReadiness, activeSubtitle, setActiveSubtitle } = subs;

  // Stream e áudio alternativo
  const audio = useAlternateAudio({
    source,
    playerRef,
    paused,
    currentTime,
    setIsBuffering,
    setCurrentTime,
    isSwitchingAudioRef,
    audioOffsetRef,
    wasPlayingBeforeAudioSwitchRef,
    lastKnownTimeRef,
    initialAudioTracks,
  });
  const { detectedAudioTracks, activeAudioTrack, resolvedStreamUrl, setResolvedStreamUrl } = audio;
  const isYouTubeSource = Boolean(getYouTubeId(source.src));

  // Reseta a lista de qualidades ao trocar de stream (ex.: HLS -> fallback embed ou troca de áudio)
  useEffect(() => {
    setVideoQualities([]);
    setAutoQuality(true);
  }, [resolvedStreamUrl]);

  // Leitura das faixas ao mudar a fonte
  const [videoInfo, setVideoInfo] = useState<VideoInfo | null>(null);
  const [mediaMeta, setMediaMeta] = useState<{ container?: string; bitrateKbps?: number } | null>(null);
  const [showStats, setShowStats] = useState<boolean>(false);
  const { detectedChapters, isInspecting } = useMediaInspection({
    source,
    hasSource,
    title,
    catalogEpisodeId,
    autoPlay,
    initialChapters,
    initialSubtitles,
    initialAudioTracks,
    audio,
    subs,
    currentChapterRef,
    pendingPlayRef,
    totalDurationRef,
    setPlaybackError,
    setResumePrompt,
    setMediaTitle,
    setParsedMetadata,
    setDuration,
    setVideoInfo,
    setMediaMeta,
  });
  const codecNotice = useVideoCodecNotice({ playerRef, videoInfo, resolvedStreamUrl });

  // Sala (Watch Party)
  const room = useRoomSync({
    playerRef,
    lastKnownTimeRef,
    isSwitchingAudioRef,
    isExplicitSeekingRef,
    audioOffsetRef,
    handleSeekRef,
    paused,
    setPaused,
    currentTime,
    playbackRate,
    setPlaybackRate,
    readiness,
    isBuffering,
    sourceUrl: source.src,
    detectedAudioTracks,
    detectedSubtitles,
    onMediaChangeRequested,
    isWatchPartyOpen: propIsWatchPartyOpen,
    onToggleWatchParty,
    onCloseWatchParty,
  });
  const { syncStatus, setSyncToast, isWatchPartyOpen, handleToggleWatchParty, handleCloseWatchParty } = room;

  // Capítulos
  const normalizedChapters = normalizeChapters(detectedChapters, duration);
  const normalizedChaptersRef = useRef<Chapter[]>(normalizedChapters);
  normalizedChaptersRef.current = normalizedChapters;

  // Detecção de capítulo pulável (Abertura / Encerramento / Recap) estilo Netflix / Crunchyroll
  const skippableChapter = React.useMemo(() => {
    return getSkippableChapter(currentTime, normalizedChapters);
  }, [currentTime, normalizedChapters]);

  const controls = useControlsVisibility(paused);
  const { handleMenuOpenChange } = controls;
  useEffect(() => {
    if (liveFocused) handleMenuOpenChange(false);
  }, [liveFocused, handleMenuOpenChange]);

  // Fila da sala: o botão "próximo" só fica ativo com itens na fila
  const playlist = roomState?.playlist;
  const queueSize = playlist?.length ?? 0;
  const { seriesId, seriesType } = seriesContext ?? {};
  const queuedEpisodeIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const { catalogEpisode } of playlist ?? []) {
      if (catalogEpisode && catalogEpisode.seriesId === seriesId && catalogEpisode.seriesType === seriesType) {
        ids.add(catalogEpisode.episodeId);
      }
    }
    return ids;
  }, [playlist, seriesId, seriesType]);
  const playNextInQueue = () => {
    const next = syncManager.getPlaylist()[0];
    if (next && syncManager.isRoomHost()) onPlayPlaylistItem?.(next);
  };

  // Web Audio Boost attachment to native video element
  useEffect(() => {
    const timer = setTimeout(() => {
      if (playerRef.current?.el) {
        const videoEl = playerRef.current.el.querySelector('video');
        if (videoEl) {
          audioBoost.attachToElement(videoEl);
          syncPlayerMute();
          if (document.pictureInPictureEnabled && typeof videoEl.requestPictureInPicture === 'function') {
            setCanPip(true);
          }
        }
      }
    }, 500);

    return () => clearTimeout(timer);
  }, [source.src, resolvedStreamUrl, syncPlayerMute]);

  useDiscordPresence({ paused, currentTime, duration });
  useNativeVideoEvents({
    playerRef,
    resolvedStreamUrl,
    source,
    catalogEpisodeId,
    resumePrompt,
    isSwitchingAudioRef,
    audioOffsetRef,
    totalDurationRef,
    isExplicitSeekingRef,
    pendingSeekRef: audio.pendingSeekRef,
    lastKnownTimeRef,
    wasPlayingBeforeSeekRef,
    handleSeekRef,
    currentChapterRef,
    normalizedChaptersRef,
    setBuffered,
    setBufferedRanges,
    setCurrentTime,
    setPaused,
    setIsBuffering,
    setResumePrompt,
    setLiveResolution,
  });

  const playback = usePlaybackControls({
    playerRef,
    source,
    title,
    catalog,
    catalogTitle: catalogHeading,
    mediaTitle,
    duration,
    currentTime,
    paused,
    muted,
    syncStatus,
    detectedChapters,
    detectedSubtitles,
    detectedAudioTracks,
    resumePrompt,
    remuxFrom: audio.remuxFrom,
    isSwitchingAudioRef,
    audioOffsetRef,
    wasPlayingBeforeAudioSwitchRef,
    wasPlayingBeforeSeekRef,
    pendingPlayRef,
    pendingSeekRef: audio.pendingSeekRef,
    lastKnownTimeRef,
    isExplicitSeekingRef,
    handleSeekRef,
    setPaused,
    setCurrentTime,
    setIsBuffering,
    setResumePrompt,
    setSyncToast,
    setVolume,
    setMuted,
    setPlaybackRate,
    setVolumeBoost: prefs.setVolumeBoost,
  });

  usePlaybackReadiness({
    readiness, autoPlay, paused, setPaused, setPlaybackRate, playerRef, source,
    handleSeekRef, lastKnownTimeRef, pendingPlayRef, syncStatus,
  });

  const skipVote = useSkipVote({
    skippableChapter,
    chapters: normalizedChapters,
    isViewer: syncStatus.isConnected && !syncStatus.isHost,
    isConnected: syncStatus.isConnected,
    autoSkipIntro: prefs.autoSkipIntro,
    sourceSrc: source.src,
    lastKnownTimeRef,
    handleSeekRef,
    triggerOsdToast: prefs.triggerOsdToast,
  });

  usePlayerShortcuts({
    onSkipVote: skipVote.toggleVote,
    currentTime,
    duration,
    volume,
    muted,
    paused,
    activeSubtitle,
    detectedSubtitles,
    isFullscreen: fullscreen.isFullscreen,
    videoActive: !liveFocused,
    syncStatus,
    skippableChapter,
    isYouTube: isYouTubeSource,
    subtitleDelay: prefs.subtitleDelay,
    audioDelay: prefs.audioDelay,
    lastKnownTimeRef,
    setSyncToast,
    setActiveSubtitle,
    triggerFullscreenVisuals: fullscreen.triggerFullscreenVisuals,
    handlePlayToggle: playback.handlePlayToggle,
    handleSeek: playback.handleSeek,
    handleVolumeChange: playback.handleVolumeChange,
    handleMuteToggle: playback.handleMuteToggle,
    handleFullscreenToggle: fullscreen.handleFullscreenToggle,
    handleToggleAspect: prefs.handleToggleAspect,
    handleToggleWatchParty,
    handleSubtitleDelayChange: prefs.handleSubtitleDelayChange,
    handleAudioDelayChange: prefs.handleAudioDelayChange,
    onToggleStats: () => setShowStats((v) => !v),
  });

  const playerEvents = usePlayerEventHandlers({
    playerRef,
    source,
    autoPlay,
    paused,
    currentTime,
    resolvedStreamUrl,
    setResolvedStreamUrl,
    isSwitchingAudioRef,
    audioOffsetRef,
    totalDurationRef,
    wasPlayingBeforeAudioSwitchRef,
    pendingPlayRef,
    lastKnownTimeRef,
    setPlaybackError,
    setReadiness,
    setDuration,
    setPaused,
    setCurrentTime,
    setIsBuffering,
    setBuffered,
    setBufferedRanges,
    setControlsVisible: controls.setControlsVisible,
    hlsModeRef: audio.hlsModeRef,
    pendingSeekRef: audio.pendingSeekRef,
    fallbackToRemux: audio.fallbackToRemux,
  });

  const { aspectMode } = prefs;
  const { isFullscreen } = fullscreen;

  if (!hasSource) {
    const liveRoomState = roomState ?? syncManager.getRoomState();
    const currentUser = syncManager.getUser();
    return (
      <div
        id="video-player-standby"
        className="relative w-full h-full min-h-0 flex items-center justify-center select-none"
      >
        {!liveActive && <MemberGrid
          members={liveRoomState?.members ?? []}
          currentUserId={currentUser.id}
          currentUsername={currentUser.username}
          roomState={liveRoomState}
          onSelectMember={onSelectMember}
        />}
        {syncStatus.reconnecting && <ReconnectingBanner />}
      </div>
    );
  }

  const { controlsVisible, resetControlsTimer } = controls;
  const isCursorHidden = !liveFocused && !controlsVisible && !paused;
  const showControls = controlsVisible || paused;

  const isViewer = syncStatus.isConnected && !syncStatus.isHost;
  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  const skipStart = skippableChapter ? getCurrentChapter(currentTime, normalizedChapters)?.startTime ?? 0 : 0;
  const skipProgress =
    skippableChapter && skippableChapter.targetTime > skipStart
      ? Math.min(100, Math.max(0, ((currentTime - skipStart) / (skippableChapter.targetTime - skipStart)) * 100))
      : 0;

  const bufferAheadNow = (() => {
    if (bufferedRanges.length > 0) {
      const activeR = bufferedRanges.find((r) => currentTime >= r.start - 0.5 && currentTime <= r.end + 0.5);
      if (activeR) return Math.max(0, activeR.end - currentTime);
      const upcoming = bufferedRanges.find((r) => r.start >= currentTime - 1 && r.start <= currentTime + 10);
      return upcoming ? Math.max(0, upcoming.end - currentTime) : 0;
    }
    return Math.max(0, buffered - currentTime);
  })();

  const pausedByName =
    room.hostPausedInfo?.username || syncManager.getRoomState()?.members.find((m) => m.isHost)?.username || 'Host';

  const expectedHostTime = isViewer ? syncManager.getExpectedPlaybackTime() : null;
  const viewerBehindSec =
    isViewer && expectedHostTime !== null && !paused ? expectedHostTime - currentTime : 0;
  const handleViewerResync = () => {
    const target = syncManager.getExpectedPlaybackTime();
    if (target === null) return;
    playback.handleSeek(target);
    prefs.triggerOsdToast(t('Sincronizado com o Host'));
  };

  const syncQualitiesFromPlayer = () => {
    const list = playerRef.current?.qualities;
    if (!list) {
      setVideoQualities([]);
      return;
    }
    const byHeight = new Map<number, { height: number; label: string; selected: boolean }>();
    for (const q of list) {
      if (!q.height || q.height <= 0) continue;
      const label = q.height >= 2160 ? '4K' : `${q.height}p`;
      const prev = byHeight.get(q.height);
      byHeight.set(q.height, { height: q.height, label, selected: Boolean(prev?.selected || q.selected) });
    }
    const sorted = Array.from(byHeight.values()).sort((a, b) => b.height - a.height);
    setVideoQualities(sorted);
    setAutoQuality(list.auto);
    const active = list.selected;
    if (active?.height) {
      setLiveResolution(active.height >= 2160 ? '4K' : `${active.height}p`);
    }
  };

  const handleQualitySelect = (choice: number | 'auto') => {
    const list = playerRef.current?.qualities;
    if (!list) return;
    if (choice === 'auto') {
      list.autoSelect();
      setAutoQuality(true);
      logger.setting('Qualidade', 'Auto');
    } else {
      let best: any = null;
      for (const q of list) {
        if (q.height === choice && (!best || (q.bitrate || 0) > (best.bitrate || 0))) {
          best = q;
        }
      }
      if (best) {
        best.selected = true;
        setAutoQuality(false);
        const label = choice >= 2160 ? '4K' : `${choice}p`;
        setLiveResolution(label);
        logger.setting('Qualidade', label);
      }
    }
    syncQualitiesFromPlayer();
  };

  const nextCatalogEpisode = (() => {
    if (!seriesContext || !onSelectEpisodeStream || queueSize > 0 || isViewer) return null;
    const idx = seriesContext.episodes.findIndex((e) => e.id === seriesContext.currentEpisodeId);
    if (idx < 0 || idx + 1 >= seriesContext.episodes.length) return null;
    return seriesContext.episodes[idx + 1];
  })();
  const showNextEpisodeCard =
    Boolean(nextCatalogEpisode) &&
    dismissedNextFor !== seriesContext?.currentEpisodeId &&
    !controls.menuOpen &&
    shouldShowNextEpisodePrompt(currentTime, duration, normalizedChapters);

  return (
    <div
      id="video-player-root"
      onMouseMove={resetControlsTimer}
      onPointerDown={resetControlsTimer}
      style={isCursorHidden ? { cursor: 'none' } : undefined}
      className={`relative w-full h-full lu-video-bg aspect-${aspectMode} overflow-hidden select-none group text-lu-text ${isCursorHidden ? 'hide-cursor cursor-none' : ''} ${liveFocused ? 'screen-covering' : ''}`}
    >
      <div className="relative h-full w-full">
        <div id="room-video-frame" className={`relative w-full h-full min-w-0 min-h-0 bg-black ${liveFocused ? 'invisible pointer-events-none' : ''}`}>
          {/* Vidstack Media Player Core */}
          <MediaPlayer
            ref={playerRef}
            src={audio.mediaSource}
            // Remux fMP4 não aceita seek (seekable = 0–0): sem a duração real o Vidstack calcula duration = 0 e,
            // a cada play depois de um pause, "reinicia" o trecho do começo. Informar a duração evita isso.
            duration={audio.isRemuxStream && duration > 0 ? duration : undefined}
            autoPlay={autoPlay && (!readiness.selectedSubtitle.required || (readiness.selectedSubtitle.ready && !readiness.selectedSubtitle.failed))}
            // hls.js vem do próprio pacote (carregado só quando um áudio alternativo usa HLS), nunca de CDN
            onProviderChange={(provider) => {
              if (provider) providerReadyRef.current = true;
              if (isHLSProvider(provider)) {
                provider.library = () => import('hls.js');
                provider.config = {
                  capLevelToPlayerSize: false,
                  abrEwmaDefaultEstimate: 20_000_000,
                  startLevel: -1,
                };
              }
              const videoEl = playerRef.current?.el?.querySelector('video');
              if (videoEl) audioBoost.attachToElement(videoEl);
              syncPlayerMute();
            }}
            onQualitiesChange={syncQualitiesFromPlayer}
            onQualityChange={syncQualitiesFromPlayer}
            // O MediaProvider do Vidstack (React) só carrega o provedor ao montar o <video>. Ao trocar de "video" para "hls"
            // (e voltar) o elemento é o mesmo, então pedimos o carregamento do provedor novo à mão (exceto YouTube iframe).
            onProviderLoaderChange={(loader) => {
              if (!loader || !providerReadyRef.current) return;
              if (resolvedStreamUrl.startsWith('youtube/') || loader.name === 'youtube') return;
              requestAnimationFrame(() => {
                const videoEl = playerRef.current?.el?.querySelector('video') as HTMLVideoElement | null;
                if (videoEl) mediaProviderRef.current?.load(videoEl);
              });
            }}
            playsInline
            logLevel="warn"
            playbackRate={playbackRate}
            volume={volume}
            muted={muted}
            inert={liveFocused}
            onCanPlay={playerEvents.onCanPlay}
            onTimeUpdate={playerEvents.onTimeUpdate}
            onPlay={playerEvents.onPlay}
            onPlaying={playerEvents.onPlaying}
            onPause={playerEvents.onPause}
            onDurationChange={playerEvents.onDurationChange}
            onProgress={playerEvents.onProgress}
            onWaiting={playerEvents.onWaiting}
            onEnded={() => {
              // Fim do vídeo: o Host passa para o próximo da fila (os outros seguem o Host)
              if (roomState?.media && syncManager.canAutoAdvanceQueue(roomState.roomId, roomState.media.generation)) {
                playNextInQueue();
              }
            }}
            onError={playerEvents.onError}
            className={`w-full h-full aspect-${aspectMode} ${
              aspectMode === 'stretch'
                ? 'aspect-stretch object-fill [&_video]:!object-fill [&_video]:!w-full [&_video]:!h-full'
                : aspectMode === 'fill'
                ? 'aspect-fill object-cover [&_video]:!object-cover [&_video]:!w-full [&_video]:!h-full'
                : 'aspect-fit object-contain [&_video]:!object-contain [&_video]:!w-full [&_video]:!h-full'
            }`}
          >
            <MediaProvider ref={mediaProviderRef} className="w-full h-full flex items-center justify-center [&_video]:!max-w-none [&_video]:!max-h-none [&_video]:!w-full [&_video]:!h-full">
              {/* SubtitleManager owns custom tracks and their converted, retimed blobs. */}
            </MediaProvider>
            <Captions className="vds-captions" />
          </MediaPlayer>

          {!liveFocused && (
            <>
              {/* Fase da legenda selecionada; o gating continua dependendo da obrigatoriedade. */}
              {subs.isPreparingSubtitle && !subs.subtitleFailurePrompt && (
                <SubtitlePreparingBadge label={activeSubtitle?.label} status={subs.subtitlePreparationStatus} />
              )}

              {/* Falha na legenda obrigatória ou legenda bitmap sem suporte (PGS/VobSub) */}
              {subs.subtitleFailurePrompt &&
                (readiness.selectedSubtitle.required || subs.subtitleFailurePrompt.code === 'BITMAP_NOT_SUPPORTED') && (
                <SubtitleFailurePrompt
                  prompt={subs.subtitleFailurePrompt}
                  hasNext={Boolean(subs.findNextSubtitle())}
                  onTryNext={subs.handleTryNextSubtitle}
                  onWatchWithout={subs.handleWatchWithoutSubtitle}
                />
              )}

              {/* Erro de reprodução (Player · Erro de stream) */}
              {playbackError && !isSwitchingAudioRef.current && (
                <PlaybackErrorOverlay
                  error={playbackError}
                  onBack={onBack}
                  onReconnect={() => {
                    setPlaybackError(null);
                    isSwitchingAudioRef.current = false;
                    audioOffsetRef.current = 0;
                    subtitleManager.setTimeOffset(0);
                    audio.hlsModeRef.current = false;
                    audio.pendingSeekRef.current = null;
                    const ytId = getYouTubeId(source.src);
                    if (ytId) {
                      setResolvedStreamUrl(`youtube/${ytId}`);
                      return;
                    }
                    setResolvedStreamUrl(`/api/proxy?url=${encodeURIComponent(source.src)}#.mp4`);
                    const videoEl = playerRef.current?.el?.querySelector('video');
                    if (videoEl) {
                      videoEl.load();
                    }
                  }}
                />
              )}

              {/* Buffering */}
              {isBuffering && !paused && !playbackError && <BufferingOverlay bufferAheadNow={bufferAheadNow} />}

              {/* Espectador: vídeo pausado pelo Host */}
              {paused && isViewer && !playbackError && !controls.menuOpen && <HostPausedOverlay pausedByName={pausedByName} />}

              {/* Clique no vídeo: play/pause; duplo clique: tela cheia */}
              <div
                id="player-click-backdrop"
                className="absolute inset-0 z-10 cursor-pointer"
                onClick={playback.handlePlayToggle}
                onDoubleClick={fullscreen.handleFullscreenToggle}
              />

              {/* Este navegador não decodifica o vídeo (HEVC, 10 bits…): o som toca e a imagem não aparece */}
              {codecNotice.notice && <CodecNotice notice={codecNotice.notice} onDismiss={codecNotice.dismiss} />}

              {/* Retomar de onde parou */}
              {resumePrompt && (!syncStatus.isConnected || syncStatus.isHost) && (
                <ResumePrompt prompt={resumePrompt} onResume={playback.handleResumePlayback} onDismiss={() => setResumePrompt(null)} />
              )}

              {/* Pular abertura / encerramento / resumo (Player · Pular abertura) */}
              {/* Some enquanto um menu (ajustes, legendas, áudio…) está aberto, para não ficar por cima dele */}
              {skippableChapter && !controls.menuOpen && (
                <SkipChapterButton
                  chapter={skippableChapter}
                  showControls={showControls}
                  skipProgress={skipProgress}
                  viewer={isViewer}
                  voted={skipVote.voted}
                  vote={skipVote.chapterVote}
                  autoSkipIn={skipVote.autoSkipIn}
                  onSkip={() => {
                    if (isViewer) {
                      skipVote.toggleVote();
                      return;
                    }
                    logger.action(`[Player] ${skippableChapter.label} → ${formatTime(skippableChapter.targetTime)}`);
                    playback.handleSeek(skippableChapter.targetTime);
                  }}
                />
              )}

              {/* Cartão "Próximo episódio": aparece no capítulo de encerramento (ED/Ending) ou nos últimos 15 s se não houver capítulo */}
              {showNextEpisodeCard && nextCatalogEpisode && (
                <div
                  id="next-episode-prompt"
                  onClick={(e) => e.stopPropagation()}
                  className={`pointer-events-auto absolute right-4 sm:right-6 z-40 w-[min(340px,calc(100%-32px))] p-3.5 rounded-[16px] bg-lu-bg2/94 backdrop-blur-md border border-lu-border-strong shadow-[0_16px_40px_rgba(0,0,0,0.65)] flex flex-col gap-2.5 transition-[bottom] duration-200 ${
                    skippableChapter
                      ? showControls
                        ? 'bottom-[168px] sm:bottom-[176px]'
                        : 'bottom-[78px]'
                      : showControls
                      ? 'bottom-24 sm:bottom-28'
                      : 'bottom-6'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-lu-accent">
                        {t('Próximo episódio')} · {episodeTag(nextCatalogEpisode.season, nextCatalogEpisode.episode)}
                      </div>
                      <div className="text-[14px] font-semibold text-lu-text truncate mt-0.5">
                        {nextCatalogEpisode.title || t('Episódio {v1}', { v1: nextCatalogEpisode.episode })}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={t('Fechar')}
                      onClick={() => setDismissedNextFor(seriesContext?.currentEpisodeId ?? '')}
                      className="w-7 h-7 rounded-lg inline-flex items-center justify-center text-lu-muted hover:text-lu-text hover:bg-white/8 flex-none"
                    >
                      <X size={15} />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      resetControlsTimer();
                      setNextEpisodeTarget(nextCatalogEpisode);
                    }}
                    className="w-full h-9 px-3 rounded-[10px] inline-flex items-center justify-center gap-2 bg-lu-accent text-lu-bg hover:bg-lu-accent-hover text-[13px] font-semibold transition-colors"
                  >
                    <Play size={14} className="fill-current" />
                    <span>{t('Escolher fonte do próximo')}</span>
                  </button>
                </div>
              )}

              {/* Controles (somem após 3 s de inatividade) */}
              <div
                className={`absolute inset-0 z-30 transition-opacity duration-300 ${
                  showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
                }`}
              >
                <PlayerControls
                  title={mediaTitle}
                  catalogTitle={catalogHeading}
                  paused={paused}
                  currentTime={currentTime}
                  duration={duration}
                  buffered={buffered}
                  bufferedRanges={bufferedRanges}
                  isInspecting={isInspecting}
                  parsedMetadata={parsedMetadata}
                  videoInfo={videoInfo}
                  liveResolution={liveResolution}
                  qualities={videoQualities}
                  autoQuality={autoQuality}
                  onQualitySelect={handleQualitySelect}
                  isYouTube={isYouTubeSource}
                  volume={volume}
                  muted={muted}
                  playbackRate={playbackRate}
                  volumeBoost={prefs.volumeBoost}
                  isFullscreen={isFullscreen}
                  isPip={isPip}
                  canPip={canPip}
                  aspectCover={aspectMode !== 'fit'}
                  aspectMode={aspectMode}
                  chapters={normalizedChapters}
                  subtitles={detectedSubtitles}
                  activeSubtitle={activeSubtitle}
                  audioTracks={detectedAudioTracks}
                  activeAudioTrack={activeAudioTrack}
                  onPlayToggle={playback.handlePlayToggle}
                  onSeek={playback.handleSeek}
                  onVolumeChange={playback.handleVolumeChange}
                  onMuteToggle={playback.handleMuteToggle}
                  onPlaybackRateChange={playback.handlePlaybackRateChange}
                  onVolumeBoostChange={playback.handleVolumeBoostChange}
                  autoSkipIntro={prefs.autoSkipIntro}
                  onAutoSkipIntroChange={prefs.setAutoSkipIntro}
                  audioDelay={prefs.audioDelay}
                  onAudioDelayChange={prefs.handleAudioDelayChange}
                  subtitleDelay={prefs.subtitleDelay}
                  onSubtitleDelayChange={prefs.handleSubtitleDelayChange}
                  subtitleFontSize={prefs.subtitleFontSize}
                  onSubtitleFontSizeChange={prefs.handleSubtitleFontSizeChange}
                  subtitleBottomOffset={prefs.subtitleBottomOffset}
                  onSubtitleBottomOffsetChange={prefs.handleSubtitleBottomOffsetChange}
                  onFullscreenToggle={fullscreen.handleFullscreenToggle}
                  onPipToggle={handlePipToggle}
                  onToggleAspect={prefs.handleToggleAspect}
                  // Legenda selecionada é estado local: nada é enviado à sala
                  onSubtitleChange={(sub) => setActiveSubtitle(sub)}
                  onAudioTrackChange={audio.handleAudioTrackChange}
                  onWatchPartyToggle={handleToggleWatchParty}
                  watchPartyMembersCount={syncStatus.membersCount}
                  isWatchPartyConnected={syncStatus.isConnected}
                  isHost={syncStatus.isHost}
                  onBack={isFullscreen ? undefined : onBack}
                  onAddSubtitle={onAddSubtitle}
                  seriesContext={seriesContext}
                  onSelectEpisodeStream={onSelectEpisodeStream}
                  onQueueEpisodeStream={onQueueEpisodeStream}
                  queuedEpisodeIds={queuedEpisodeIds}
                  externalEpisodesTarget={nextEpisodeTarget}
                  onExternalEpisodesTargetConsumed={() => setNextEpisodeTarget(null)}
                  onNext={syncStatus.isConnected && syncStatus.isHost ? playNextInQueue : undefined}
                  hasNext={queueSize > 0}
                  viewerBehindSec={viewerBehindSec}
                  onResync={isViewer ? handleViewerResync : undefined}
                  showStats={showStats}
                  onToggleStats={() => setShowStats((v) => !v)}
                  onMenuOpenChange={handleMenuOpenChange}
                />
              </div>

              <VideoStatsOverlay
                open={showStats}
                onClose={() => setShowStats(false)}
                playerRef={playerRef}
                videoInfo={videoInfo}
                mediaMeta={mediaMeta}
                activeAudioTrack={activeAudioTrack}
                activeSubtitle={activeSubtitle}
                resolvedStreamUrl={resolvedStreamUrl}
                isRemuxStream={audio.isRemuxStream}
                isYouTube={isYouTubeSource}
                currentTime={currentTime}
                duration={duration}
                buffered={buffered}
                bufferedRanges={bufferedRanges}
                playbackRate={playbackRate}
              />

              {/* Com os controles escondidos, sobra só uma linha fina de progresso (Player · Inativo) */}
              {!showControls && (
                <div
                  aria-hidden="true"
                  className="absolute left-0 bottom-0 h-0.5 bg-lu-accent/70 z-20 pointer-events-none"
                  style={{ width: `${progressPct}%` }}
                />
              )}

              {/* OSD: atalhos de sincronia, tamanho de legenda, ajuste de tela e eventos da sala */}
              {(prefs.osdToast || prefs.aspectToast || room.syncToast) && (
                <PlayerToasts osdToast={prefs.osdToast} aspectToast={prefs.aspectToast} syncToast={room.syncToast} />
              )}
            </>
          )}
        </div>
      </div>

      {syncStatus.reconnecting && <ReconnectingBanner />}
      {/* Mensagens do chat com o painel fechado (até 3) */}
      {!isWatchPartyOpen && room.chatToasts.length > 0 && (
        <ChatToasts
          toasts={room.chatToasts}
          onOpen={() => {
            handleToggleWatchParty();
            room.setChatToasts([]);
          }}
        />
      )}

    </div>
  );
};
