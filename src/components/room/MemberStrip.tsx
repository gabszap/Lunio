import React from 'react';
import { ChevronDown, ChevronUp, Crown } from 'lucide-react';
import type { RoomMember, RoomState } from '../../types/sync';
import { t } from '../../lib/i18n';
import { Dot, cx } from '../ui';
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
  if (ordered.length === 0 && !sourceTile) return null;

  if (collapsed && onToggleCollapse && !sourceTile) {
    return (
      <div className="room-members relative group/restore flex-none h-3 -my-1 [@media(hover:none)]:h-7 [@media(hover:none)]:my-0 flex items-center justify-center z-20">
        <span
          aria-hidden="true"
          className="w-10 h-1 rounded-full bg-white/15 transition-opacity duration-150 group-hover/restore:opacity-0 [@media(hover:none)]:hidden"
        />
        <button
          id="btn-toggle-member-strip"
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={false}
          aria-label={t('Mostrar participantes ({n})', { n: ordered.length })}
          className="absolute left-1/2 -translate-x-1/2 inline-flex items-center gap-1 h-6 px-2.5 rounded-full bg-lu-elevated/95 border border-lu-border-strong text-[11px] font-medium text-lu-muted hover:text-lu-text shadow-md opacity-0 [@media(hover:none)]:opacity-100 group-hover/restore:opacity-100 focus-visible:opacity-100 transition-opacity duration-150 whitespace-nowrap"
        >
          <ChevronUp size={13} aria-hidden="true" />
          <span>{t('Mostrar participantes ({n})', { n: ordered.length })}</span>
        </button>
      </div>
    );
  }

  const toggleLabel = collapsed ? t('Mostrar participantes ({n})', { n: ordered.length }) : t('Ocultar participantes');
  return (
    <div className="room-members relative group/strip flex-none">
      {onToggleCollapse && (
        <button
          id="btn-toggle-member-strip"
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={!collapsed}
          aria-controls="room-member-strip"
          aria-label={toggleLabel}
          title={toggleLabel}
          className="absolute -top-3 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-1 h-6 px-2.5 rounded-full bg-lu-elevated/95 border border-lu-border-strong text-[11px] font-medium text-lu-muted hover:text-lu-text shadow-md opacity-0 [@media(hover:none)]:opacity-100 group-hover/strip:opacity-100 focus-visible:opacity-100 transition-opacity duration-150 whitespace-nowrap"
        >
          {collapsed ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          <span>{toggleLabel}</span>
        </button>
      )}
      <div
        id="room-member-strip"
        aria-label={t('Participantes')}
        className="h-[96px] flex items-stretch gap-2.5 overflow-x-auto no-scrollbar py-0.5"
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
};
