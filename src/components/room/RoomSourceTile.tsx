import React, { useEffect, useRef } from 'react';
import { Film, MonitorPlay, MoveUpRight } from 'lucide-react';
import { t } from '../../lib/i18n';
import { useScreenShare } from '../player/ScreenShareContext';
import { Dot } from '../ui';

/** Copia quadros dos renderizadores do palco sem criar outra reprodução para a miniatura. */
function SourcePreview({ selector }: { selector: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const draw = () => {
      if (document.hidden) return;
      const source = document.querySelector<HTMLVideoElement | HTMLCanvasElement>(selector);
      const isVideo = source instanceof HTMLVideoElement;
      if (!source || (isVideo && source.readyState < 2)) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        return;
      }
      const width = isVideo ? source.videoWidth : source.width;
      const height = isVideo ? source.videoHeight : source.height;
      if (!width || !height) return;
      const scale = Math.min(canvas.width / width, canvas.height / height);
      const w = width * scale;
      const h = height * scale;
      try {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
      } catch {
        // Um provedor pode trocar o quadro durante a cópia.
      }
    };

    draw();
    const timer = window.setInterval(draw, 125);
    return () => window.clearInterval(timer);
  }, [selector]);
  return <canvas ref={canvasRef} width={256} height={144} aria-hidden="true" className="absolute inset-0 w-full h-full object-contain" />;
}

export function RoomSourceTile() {
  const screen = useScreenShare();
  const video = screen.liveFocused;
  const label = video ? t('Focar vídeo da sala') : screen.liveActive ? t('Focar transmissão') : t('Assistir transmissão');
  const livePreview = screen.viewing ? '#room-live-canvas' : screen.host.showPreview && screen.host.preview ? '#room-host-preview' : null;
  const preview = video ? '#room-video-frame video' : livePreview;
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => {
        if (video) screen.focusStage('video');
        else if (screen.liveActive) screen.focusStage('live');
        else screen.watch();
      }}
      className="relative flex w-[164px] flex-none items-center justify-center overflow-hidden rounded-[12px] border border-lu-border bg-lu-elevated text-lu-muted transition-colors hover:border-lu-accent focus-visible:border-lu-accent"
    >
      {video ? <Film size={23} aria-hidden="true" /> : <MonitorPlay size={23} aria-hidden="true" />}
      {preview && <SourcePreview key={preview} selector={preview} />}
      <span className="absolute bottom-2 left-2 inline-flex items-center gap-1.5 rounded-md bg-lu-bg/95 px-2 py-1 text-[11px] font-semibold text-lu-text">
        {!video && <Dot tone="error" />}
        {video ? t('Vídeo da sala') : t('Ao vivo')}
      </span>
      <MoveUpRight size={23} aria-hidden="true" className="absolute bottom-2 right-2 rounded-md bg-lu-bg/95 p-1 text-lu-text" />
    </button>
  );
}
