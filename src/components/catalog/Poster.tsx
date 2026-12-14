import React, { useEffect, useState } from 'react';
import { Film } from 'lucide-react';
import {
  CatalogItem,
  isSeriesType,
} from '../../lib/catalog';
import { cx } from '../ui';
import { t } from '../../lib/i18n';

const PLACEHOLDER_GRADIENTS = [
  'linear-gradient(160deg,#2A2250,#14172B)',
  'linear-gradient(160deg,#1B2F4A,#101826)',
  'linear-gradient(160deg,#3A2260,#171230)',
  'linear-gradient(160deg,#173A47,#0E1A24)',
  'linear-gradient(160deg,#2E2A57,#12132A)',
  'linear-gradient(160deg,#40305E,#1A1328)',
];

export const gradientFor = (id: string) => {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return PLACEHOLDER_GRADIENTS[h % PLACEHOLDER_GRADIENTS.length];
};

// ───────────────────────── Pôster ─────────────────────────

export const Poster: React.FC<{ item: CatalogItem; className?: string; iconSize?: number; motionRole?: 'card' | 'detail' }> = ({ item, className, iconSize = 32, motionRole }) => {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [item.poster]);
  return (
    <span
      data-catalog-poster={motionRole}
      className={cx('relative flex-none rounded-xl border border-lu-border overflow-hidden flex items-center justify-center text-lu-text/35', className)}
      style={{ background: gradientFor(item.id) }}
    >
      {item.poster && !failed ? (
        <img key={item.poster} src={item.poster} alt="" loading="lazy" onError={() => setFailed(true)} className="absolute inset-0 w-full h-full object-cover transition-[opacity,transform] duration-300 group-hover:scale-[1.03]" />
      ) : (
        <Film size={iconSize} />
      )}
    </span>
  );
};

export function WatchProgressBar({ progress }: { progress?: number }) {
  if (progress === undefined || !Number.isFinite(progress) || progress <= 0) return null;
  const percent = Math.min(100, Math.round(progress * 100));
  return (
    <span
      role="progressbar"
      aria-label={t('Progresso')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className="absolute left-2 right-2 bottom-2 h-1 rounded-full bg-black/55 overflow-hidden"
    >
      <span className="block h-full rounded-full bg-lu-accent" style={{ width: `${percent}%` }} />
    </span>
  );
}

export const PosterCard: React.FC<{
  item: CatalogItem;
  onOpen: (item: CatalogItem) => void;
  showType?: boolean;
  fluid?: boolean;
  /** 0 a 1: barra de progresso no pé do cartaz ("continuar assistindo"). */
  progress?: number;
}> = ({ item, onOpen, showType, fluid, progress }) => (
  <button
    type="button"
    data-catalog-card
    onClick={() => onOpen(item)}
    className={cx('group flex flex-col items-start gap-2 text-left rounded-xl flex-none transition-transform duration-150 active:scale-[0.97]', fluid ? 'w-full' : 'w-[128px] sm:w-[152px]')}
  >
    <span className="relative block w-full">
      <Poster item={item} motionRole="card" className="w-full aspect-[2/3] transition-[transform,border-color,box-shadow] duration-200 group-hover:-translate-y-1 group-hover:border-lu-accent/40 group-hover:shadow-[0_12px_28px_rgba(0,0,0,0.45)]" />
      <WatchProgressBar progress={progress} />
    </span>
    <span className="flex flex-col min-w-0 w-full">
      <span className="text-[13px] font-semibold text-lu-text leading-snug line-clamp-2 break-words" title={item.name}>{item.name}</span>
      <span className="text-[12px] text-lu-muted">
        {showType ? `${isSeriesType(item.type) ? t('Série') : t('Filme')}${item.year ? ` · ${item.year}` : ''}` : item.year || ' '}
      </span>
    </span>
  </button>
);
