import { useEffect, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { AudioTrackOption, Chapter, SubtitleTrack, VideoInfo } from '../../types/media';
import { formatTime } from '../../lib/chapters';
import { apiFetch } from '../../lib/access';
import { checkAudioSupport } from '../../lib/audioSupport';
import { logger } from '../../lib/logger';
import { isRemoteSource } from '../../lib/linkId';
import { getYouTubeId, resolveMediaRef } from '../../lib/media';
import { sessionManager } from '../../lib/session';
import { getProgressStorageKey } from './progress';
import { readStartTime } from '../../lib/startTime';
import { getWatchedEpisodes } from '../../lib/catalog';
import type { useAlternateAudio } from './useAlternateAudio';
import type { useSubtitles } from './useSubtitles';

/**
 * Ao mudar a fonte: decide a URL do stream, lê faixas/capítulos/duração no servidor (FFmpeg), abre a sessão de mídia,
 * resolve as legendas e sugere "continuar de onde parou".
 */
export function useMediaInspection(args: {
  source: { src: string; fingerprint?: string };
  hasSource: boolean;
  title?: string;
  catalogEpisodeId?: string;
  initialChapters: Chapter[];
  initialSubtitles: SubtitleTrack[];
  initialAudioTracks: AudioTrackOption[];
  audio: ReturnType<typeof useAlternateAudio>;
  subs: ReturnType<typeof useSubtitles>;
  /** Vídeo que começa sozinho (vindo da fila): não pergunta "continuar de onde parou?". */
  autoPlay?: boolean;
  currentChapterRef: MutableRefObject<Chapter | null>;
  pendingPlayRef: MutableRefObject<boolean>;
  totalDurationRef: MutableRefObject<number>;
  setPlaybackError: Dispatch<SetStateAction<any>>;
  setResumePrompt: Dispatch<SetStateAction<{ time: number; formatted: string } | null>>;
  setMediaTitle: Dispatch<SetStateAction<string>>;
  setParsedMetadata: Dispatch<SetStateAction<any>>;
  setDuration: Dispatch<SetStateAction<number>>;
  setVideoInfo: Dispatch<SetStateAction<VideoInfo | null>>;
  setMediaMeta?: Dispatch<SetStateAction<{ container?: string; bitrateKbps?: number } | null>>;
}) {
  const {
    source, hasSource, title, catalogEpisodeId, autoPlay, initialChapters, initialSubtitles, initialAudioTracks, audio, subs,
    currentChapterRef, pendingPlayRef, totalDurationRef, setPlaybackError, setResumePrompt, setMediaTitle, setParsedMetadata, setDuration, setVideoInfo, setMediaMeta,
  } = args;
  const { setResolvedStreamUrl, setDetectedAudioTracks, setActiveAudioTrack } = audio;
  const { setDetectedSubtitles, resetSubtitleState, applyResolvedSubtitles, applyLocalSubtitles } = subs;

  const [detectedChapters, setDetectedChapters] = useState<Chapter[]>(initialChapters);
  const [isInspecting, setIsInspecting] = useState<boolean>(false);

  useEffect(() => {
    if (title) setMediaTitle(title);
  }, [title]);

  // Inspeção automática de faixas via FFmpeg ao mudar a fonte
  useEffect(() => {
    let isCancelled = false;
    setPlaybackError(null);
    setVideoInfo(null);
    setMediaMeta?.(null);
    resetSubtitleState();
    currentChapterRef.current = null;
    pendingPlayRef.current = false;

    if (!hasSource) {
      setResolvedStreamUrl('');
      setIsInspecting(false);
      sessionManager.closeSession();
      return;
    }

    // Checa se há progresso salvo para sugerir retomada em popup (o vídeo sempre inicia do 0)
    try {
      const savedTime = parseFloat(localStorage.getItem(getProgressStorageKey(source.src)) || '0');
      const watched = catalogEpisodeId && getWatchedEpisodes().has(catalogEpisodeId);
      // O `?t=` do link ou o instante do "continuar assistindo" já decidem a posição: nada de perguntar
      if (savedTime > 10 && !watched && !autoPlay && readStartTime() === null) {
        setResumePrompt({ time: savedTime, formatted: formatTime(savedTime) });
      } else {
        setResumePrompt(null);
      }
    } catch {
      setResumePrompt(null);
    }

    const ytId = getYouTubeId(source.src);
    if (ytId) {
      setResolvedStreamUrl('');
      setIsInspecting(true);
      setDetectedChapters(initialChapters);
      setDetectedSubtitles(initialSubtitles);
      setDetectedAudioTracks([]);
      setActiveAudioTrack(null);
      const controller = new AbortController();
      apiFetch(`/api/youtube/info?id=${encodeURIComponent(ytId)}`, { signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then((info) => {
          if (isCancelled) return;
          if (info?.mode === 'hls' && typeof info.masterUrl === 'string') {
            if (info.title) setMediaTitle(info.title);
            if (typeof info.duration === 'number' && info.duration > 0) {
              totalDurationRef.current = info.duration;
              setDuration(info.duration);
            }
            const chaps: Chapter[] = Array.isArray(info.chapters) ? info.chapters : [];
            if (chaps.length > 0) setDetectedChapters(chaps);
            const ytSubs: SubtitleTrack[] = Array.isArray(info.subtitles) ? info.subtitles : [];
            const allSubs = [...initialSubtitles, ...ytSubs];
            applyLocalSubtitles(allSubs);
            setResolvedStreamUrl(info.masterUrl);
            logger.info(`[Mídia] YouTube via yt-dlp/HLS: ${info.title || ytId}`);
          } else {
            throw new Error('no_hls');
          }
        })
        .catch(() => {
          if (isCancelled) return;
          setResolvedStreamUrl(`youtube/${ytId}`);
          logger.info(`[Mídia] YouTube via embed (fallback): ${ytId}`);
        })
        .finally(() => {
          if (!isCancelled) setIsInspecting(false);
        });
      return () => {
        isCancelled = true;
        controller.abort();
      };
    }

    const isRemoteStream = isRemoteSource(source.src);

    // Roteia via proxy nativo para bypass de CORS, SSL e redirecionamento de links debrid
    if (isRemoteStream && !source.src.startsWith('/api/proxy')) {
      const proxyUrl = `/api/proxy?url=${encodeURIComponent(source.src)}#.mp4`;
      setResolvedStreamUrl(proxyUrl);
    } else {
      setResolvedStreamUrl(source.src);
    }

    if (isRemoteStream) {
      setIsInspecting(true);
      logger.info('[Mídia] Lendo faixas de áudio, legendas e capítulos…');

      resolveMediaRef(source.src, initialSubtitles, source.fingerprint)
        .then(async (resolvedMedia) => {
          if (isCancelled || !resolvedMedia) return;

          // Fase 2: Registra a sessão de mídia formal com generation tracking
          sessionManager.createSession(resolvedMedia, 0);

          setVideoInfo(resolvedMedia.video ?? null);
          setMediaMeta?.({
            container: resolvedMedia.container,
            bitrateKbps: resolvedMedia.bitrateKbps,
          });
          audio.videoCodecRef.current = resolvedMedia.video?.codec ?? null;

          if (resolvedMedia.title) {
            setMediaTitle(resolvedMedia.title);
            logger.info(`[Mídia] Título: ${resolvedMedia.title}`);
          }
          if (resolvedMedia.parsedTorrent) {
            setParsedMetadata(resolvedMedia.parsedTorrent);
          }
          if (resolvedMedia.duration && resolvedMedia.duration > 0) {
            totalDurationRef.current = resolvedMedia.duration;
            setDuration(resolvedMedia.duration);
            logger.info(`[Mídia] Duração: ${formatTime(resolvedMedia.duration)}`);
          }

          const audios: AudioTrackOption[] = (resolvedMedia.audioTracks || []).map((a) => ({
            id: a.id,
            index: a.index,
            label: a.label,
            language: a.language,
            codec: a.codec,
            channels: a.channels,
            bitrateKbps: a.bitrateKbps,
            isDefault: a.isDefault,
          }));

          const chaps: Chapter[] = (resolvedMedia.chapters || []).map((c) => ({
            startTime: c.startTime,
            endTime: c.endTime,
            title: c.title,
          }));

          // Se duration não estiver presente, infere duração pelo término do último capítulo
          if (chaps.length > 0) {
            const maxChapEnd = Math.max(0, ...chaps.map((c) => c.endTime || c.startTime || 0));
            if (maxChapEnd > totalDurationRef.current) {
              totalDurationRef.current = maxChapEnd;
              setDuration(maxChapEnd);
              logger.info(`[Mídia] Duração estimada pelos capítulos: ${formatTime(maxChapEnd)}`);
            }
          }

          if (audios.length > 0) {
            setDetectedAudioTracks(audios);
            setActiveAudioTrack(audios[0]);
            logger.info(`[Mídia] ${audios.length} ${audios.length === 1 ? 'faixa' : 'faixas'} de áudio`);
            const primaryAudio = checkAudioSupport(audios[0].codec);
            if (primaryAudio.supported === false) {
              logger.info(`[Áudio] Faixa principal em ${primaryAudio.label} não é suportada por este navegador; convertendo áudio para AAC`);
              audio.handleAudioTrackChange(audios[0], { auto: true });
            }
          } else {
            setDetectedAudioTracks(initialAudioTracks);
          }

          if (chaps.length > 0) {
            setDetectedChapters(chaps);
            logger.info(`[Mídia] ${chaps.length} ${chaps.length === 1 ? 'capítulo' : 'capítulos'}`);
          } else {
            setDetectedChapters(initialChapters);
          }

          await applyResolvedSubtitles(resolvedMedia, audios, () => isCancelled);
        })
        .catch((err) => {
          logger.warn('[Mídia] Não deu pra ler todas as faixas:', err);
        })
        .finally(() => {
          if (!isCancelled) setIsInspecting(false);
        });
    } else {
      setDetectedAudioTracks(initialAudioTracks);
      setDetectedChapters(initialChapters);
      applyLocalSubtitles();
      setActiveAudioTrack(initialAudioTracks[0] || null);
    }

    return () => {
      isCancelled = true;
    };
  }, [source.src]);

  return { detectedChapters, isInspecting };
}
