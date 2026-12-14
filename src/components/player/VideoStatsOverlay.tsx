import React, { useEffect, useState, type RefObject } from 'react';
import { X } from 'lucide-react';
import type { MediaPlayerInstance } from '@vidstack/react';
import type { AudioTrackOption, SubtitleTrack, VideoInfo } from '../../types/media';
import { audioCodecLabel } from '../../lib/audioSupport';
import { formatTime } from '../../lib/chapters';
import { isHlsStreamUrl } from '../../lib/hls';
import { t } from '../../lib/i18n';
import { videoCodecLabel } from '../../lib/videoSupport';
import { getVideoElement } from './dom';

export function formatBitrate(kbps?: number | null): string {
  if (!kbps || !Number.isFinite(kbps) || kbps <= 0) return '';
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(kbps >= 10000 ? 1 : 2).replace(/\.?0+$/, '')} Mbps`;
  return `${Math.round(kbps)} kbps`;
}

interface LiveStats {
  width: number;
  height: number;
  droppedFrames: number;
  totalFrames: number;
  readyState: number;
}

export interface VideoStatsOverlayProps {
  open: boolean;
  onClose: () => void;
  playerRef: RefObject<MediaPlayerInstance | null>;
  videoInfo: VideoInfo | null;
  mediaMeta: { container?: string; bitrateKbps?: number } | null;
  activeAudioTrack: AudioTrackOption | null;
  activeSubtitle: SubtitleTrack | null;
  resolvedStreamUrl: string;
  isRemuxStream: boolean;
  isYouTube: boolean;
  currentTime: number;
  duration: number;
  buffered: number;
  bufferedRanges: { start: number; end: number }[];
  playbackRate: number;
}

/**
 * Painel técnico sobreposto estilo `mpv` (atalho `I` ou menu Ajustes):
 * exibe codec, resolução, FPS, bitrate, frames perdidos, áudio, modo de entrega e buffer.
 */
export const VideoStatsOverlay: React.FC<VideoStatsOverlayProps> = ({
  open,
  onClose,
  playerRef,
  videoInfo,
  mediaMeta,
  activeAudioTrack,
  activeSubtitle,
  resolvedStreamUrl,
  isRemuxStream,
  isYouTube,
  currentTime,
  duration,
  buffered,
  bufferedRanges,
  playbackRate,
}) => {
  const [live, setLive] = useState<LiveStats>({ width: 0, height: 0, droppedFrames: 0, totalFrames: 0, readyState: 0 });

  useEffect(() => {
    if (!open) return;
    const read = () => {
      const el = getVideoElement(playerRef);
      if (!el) return;
      const q = typeof el.getVideoPlaybackQuality === 'function' ? el.getVideoPlaybackQuality() : null;
      setLive({
        width: el.videoWidth || 0,
        height: el.videoHeight || 0,
        droppedFrames: q?.droppedVideoFrames ?? 0,
        totalFrames: q?.totalVideoFrames ?? 0,
        readyState: el.readyState ?? 0,
      });
    };
    read();
    const id = window.setInterval(read, 500);
    return () => window.clearInterval(id);
  }, [open, playerRef, resolvedStreamUrl]);

  if (!open) return null;

  const isHls = isHlsStreamUrl(resolvedStreamUrl);
  const deliveryMode = isYouTube
    ? 'YouTube'
    : isHls
    ? t('HLS compartilhado')
    : isRemuxStream
    ? t('Remux fMP4')
    : t('Direto (Range)');

  const activeRange = bufferedRanges.find((r) => currentTime >= r.start - 1.5 && currentTime <= r.end + 0.5);
  const bufferAhead =
    bufferedRanges.length > 0
      ? activeRange
        ? Math.max(0, activeRange.end - currentTime)
        : 0
      : Math.max(0, buffered - currentTime);

  const width = live.width || videoInfo?.width || 0;
  const height = live.height || videoInfo?.height || 0;
  const resolutionText = width && height ? `${width}×${height}` : '—';
  const fpsText = videoInfo?.fps ? `${Number(videoInfo.fps.toFixed(2))} fps` : '';
  const videoCodecText = videoInfo ? [videoCodecLabel(videoInfo), videoInfo.profile].filter(Boolean).join(' · ') : '—';
  const videoBitrateText = formatBitrate(videoInfo?.bitrateKbps) || (mediaMeta?.bitrateKbps ? `${formatBitrate(mediaMeta.bitrateKbps)} (${t('arquivo')})` : '—');
  const fileBitrateText = videoInfo?.bitrateKbps && mediaMeta?.bitrateKbps ? formatBitrate(mediaMeta.bitrateKbps) : '';

  const audioCodec = activeAudioTrack?.codec ? audioCodecLabel(activeAudioTrack.codec) : '';
  const audioConverted = (isHls || isRemuxStream) && !isYouTube;
  const audioLine = activeAudioTrack
    ? [
        activeAudioTrack.label,
        audioCodec ? (audioConverted ? `${audioCodec} → AAC 256 kbps` : audioCodec) : '',
        activeAudioTrack.channels,
        formatBitrate(activeAudioTrack.bitrateKbps),
      ]
        .filter(Boolean)
        .join(' · ')
    : '—';

  const unsupportedKind = (() => {
    const raw = (activeSubtitle?.codec || '').toLowerCase();
    if (raw.includes('pgs')) return 'PGS';
    if (raw.includes('dvd') || raw.includes('vob')) return 'VobSub';
    return t('imagem');
  })();
  const subtitleLine = activeSubtitle
    ? `${activeSubtitle.label} (${activeSubtitle.unsupported ? unsupportedKind : activeSubtitle.type.toUpperCase()})`
    : t('Desativada');

  const dropPct = live.totalFrames > 0 ? ((live.droppedFrames / live.totalFrames) * 100).toFixed(1) : '0.0';
  const playbackPercent = Number.isFinite(currentTime) && Number.isFinite(duration) && duration > 0
    ? Math.floor(Math.min(100, Math.max(0, (currentTime / duration) * 100))) : null;
  const elapsed = formatTime(currentTime) + (playbackPercent === null ? '' : ` (${playbackPercent}%)`);
  const total = Number.isFinite(duration) ? formatTime(duration) : '—';

  const rows: Array<{ label: string; value: string }> = [
    { label: t('Entrega'), value: [deliveryMode, mediaMeta?.container].filter(Boolean).join(' · ') },
    { label: t('Vídeo'), value: videoCodecText },
    { label: t('Resolução'), value: [resolutionText, fpsText].filter(Boolean).join(' · ') },
    { label: t('Bitrate'), value: fileBitrateText ? `${videoBitrateText} (${t('total')}: ${fileBitrateText})` : videoBitrateText },
    { label: t('Áudio'), value: audioLine },
    { label: t('Legenda'), value: subtitleLine },
    {
      label: t('Buffer'),
      value: `+${bufferAhead.toFixed(1)} s · ${elapsed} / ${total}${playbackRate !== 1 ? ` · ${playbackRate}×` : ''}`,
    },
    {
      label: t('Quadros'),
      value: live.totalFrames > 0 ? `${live.droppedFrames} ${t('perdidos')} / ${live.totalFrames} (${dropPct}%)` : '—',
    },
  ];

  return (
    <aside
      id="video-stats-overlay"
      aria-label={t('Estatísticas do vídeo')}
      className="pointer-events-auto absolute top-16 left-3 sm:left-6 z-40 w-[min(420px,calc(100%-1.5rem))] rounded-[12px] bg-lu-bg2/95 border border-lu-border-strong shadow-xl px-3.5 py-3 text-[12px] leading-relaxed select-text"
    >
      <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-lu-border">
        <span className="font-semibold text-lu-text tracking-[0.01em]">{t('Estatísticas do vídeo')}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('Fechar estatísticas')}
          className="inline-flex items-center justify-center w-6 h-6 rounded-md text-lu-muted hover:text-lu-text hover:bg-white/8 transition-colors"
        >
          <X size={14} />
        </button>
      </div>
      <dl className="m-0 grid grid-cols-[84px_1fr] gap-x-2.5 gap-y-1 font-mono text-[11.5px] tabular">
        {rows.map((r) => (
          <React.Fragment key={r.label}>
            <dt className="text-lu-muted font-medium truncate">{r.label}</dt>
            <dd className="m-0 text-lu-text break-words min-w-0">{r.value}</dd>
          </React.Fragment>
        ))}
      </dl>
    </aside>
  );
};
