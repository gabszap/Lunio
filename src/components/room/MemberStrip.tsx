import React, { useRef } from 'react';
import { ChevronDown, ChevronUp, Crown } from 'lucide-react';
import type { RoomMember, RoomState } from '../../types/sync';
import { t } from '../../lib/i18n';
import { Dot, cx } from '../ui';
import { MotionLayout, useFlip } from '../motion';
import { RoomAvatar, memberCardTint, memberSyncMeta, sortRoomMembers } from './memberUtils';

interface MemberStripProps {
  members: RoomMember[];
  currentUserId: string;
  roomState: RoomState | null;
  onSelectMember?: (memberId: string) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  sourceTile?: React.ReactNode;
}

/**
 * Faixa horizontal compacta de participantes exibida logo abaixo da área de vídeo 16:9
 * quando há vídeo ou transmissão de tela ativa. Pode ser recolhida no hover para dar foco ao vídeo.
 */
export const MemberStrip: React.FC<MemberStripProps> = ({
  members,
  currentUserId,
  roomState,
  onSelectMember,
  collapsed = false,
  onToggleCollapse,
  sourceTile,
}) => {
  const ordered = sortRoomMembers(members, currentUserId);
  const stripRef = useRef<HTMLDivElement>(null);
  const flip = useFlip();
  if (ordered.length === 0 && !sourceTile) return null;

  const compact = collapsed && !sourceTile;
  const toggleLabel = collapsed ? t('Mostrar participantes ({n})', { n: ordered.length }) : t('Ocultar participantes');
  const strip = (
    <div className={cx('room-members relative group/strip flex-none', compact && 'z-20')}>
      {compact && (
        <span
          aria-hidden="true"
          className="absolute left-1/2 top-1.5 -translate-x-1/2 w-10 h-1 rounded-full bg-white/15 transition-opacity duration-150 group-hover/strip:opacity-0 [@media(hover:none)]:hidden"
        />
      )}
      {onToggleCollapse && (
        <button
          id="btn-toggle-member-strip"
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={!collapsed}
          aria-controls={compact ? undefined : 'room-member-strip'}
          aria-label={toggleLabel}
          title={toggleLabel}
          className={cx(
            'absolute left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-1 h-6 px-2.5 rounded-full bg-lu-elevated/95 border border-lu-border-strong text-[11px] font-medium text-lu-muted hover:text-lu-text shadow-md opacity-0 [@media(hover:none)]:opacity-100 group-hover/strip:opacity-100 focus-visible:opacity-100 transition-opacity duration-150 whitespace-nowrap',
            compact ? 'top-1/2 -translate-y-1/2' : '-top-3'
          )}
        >
          {collapsed ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          <span>{toggleLabel}</span>
        </button>
      )}
      <div
        ref={stripRef}
        id={compact ? undefined : 'room-member-strip'}
        aria-label={t('Participantes')}
        className={cx(
          'flex items-stretch gap-2.5 overflow-x-auto no-scrollbar py-0.5 transition-[height] duration-300 ease-out motion-reduce:transition-none',
          compact ? 'h-3 [@media(hover:none)]:h-7' : collapsed ? 'h-[58px]' : 'h-[96px]'
        )}
      >
      {!collapsed && ordered.map((member) => {
        const syncMeta = memberSyncMeta(member, roomState);
        return (
          <button
            key={member.id}
            type="button"
            title={`${member.username} · ${syncMeta.label}`}
            onClick={() => onSelectMember?.(member.id)}
            className={cx(
              'room-member-card relative w-[156px] flex-none rounded-[12px] border border-lu-border hover:border-lu-border-strong transition-colors flex flex-col items-center justify-center select-none overflow-hidden',
              memberCardTint(member.id, member.isHost)
            )}
          >
            <span className="absolute top-1.5 right-1.5 inline-flex items-center gap-1">
              {syncMeta.buffering ? (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-lu-warning/15 border border-lu-warning/35 text-[9.5px] font-semibold text-lu-warning animate-pulse">
                  <Dot tone="warning" />
                  {t('Carregando…')}
                </span>
              ) : syncMeta.behindBadge ? (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-lu-warning/15 border border-lu-warning/35 text-[9.5px] font-semibold text-lu-warning tabular">
                  <Dot tone="warning" />
                  {syncMeta.behindBadge}
                </span>
              ) : (
                <Dot tone={syncMeta.tone} />
              )}
            </span>

            <div className="room-member-avatar mb-6">
              <RoomAvatar name={member.username} url={member.avatarUrl} size="sm" />
            </div>

            <div className="room-member-label absolute left-2 bottom-2 right-2 flex items-center min-w-0">
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-lu-bg/80 text-[11px] font-semibold text-lu-text truncate max-w-full">
                <span className="truncate">{member.username}</span>
                {member.isHost && (
                  <span className="inline-flex items-center gap-0.5 text-[9px] font-bold tracking-[0.04em] text-lu-accent uppercase flex-none">
                    <Crown size={9} />
                    {t('Host')}
                  </span>
                )}
              </span>
            </div>
          </button>
        );
      })}
      {sourceTile}
      </div>
    </div>
  );
  return (
    <MotionLayout
      engine={flip}
      layoutKey={JSON.stringify([collapsed, Boolean(sourceTile), ordered.map((member) => member.id)])}
      elements={() => Array.from(stripRef.current?.querySelectorAll<HTMLElement>(':scope > button') ?? [])}
    >
      {strip}
    </MotionLayout>
  );
};
