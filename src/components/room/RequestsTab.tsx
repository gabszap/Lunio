import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Check, Inbox, Play, X } from 'lucide-react';
import { t } from '../../lib/i18n';
import type { PlaylistItem } from '../../types/sync';
import { IconButton } from '../ui';
import { reducedMotion, useGsap } from '../motion';

export interface RequestsTabProps {
  requests: PlaylistItem[];
  isHost: boolean;
  currentUserId: string;
  active: boolean;
  onApprove?: (item: PlaylistItem, playNow?: boolean) => void;
  onRemove?: (itemId: string) => void;
}

function RequestRow({ id, leaving, gsap, onExited, children }: {
  id: string;
  leaving: boolean;
  gsap: ReturnType<typeof useGsap>;
  onExited: (id: string) => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!leaving || !gsap || !node) return;
    const timeline = gsap.timeline({ onComplete: () => onExited(id) });
    timeline.set(node, { overflow: 'hidden' }, 0)
      .to(node, { opacity: 0, duration: 0.17, ease: 'power2.out' }, 0)
      .fromTo(node, { height: node.offsetHeight }, { height: 0, marginBottom: 0, duration: 0.25, ease: 'power2.inOut' }, 0.035);
    return () => { timeline.revert(); };
  }, [gsap, id, leaving, onExited]);

  return (
    <li ref={ref} data-request-row inert={leaving} className="shrink-0 mb-2 last:mb-0">
      <div className="flex items-center gap-2.5 p-2.5 pl-3 rounded-[12px] bg-lu-surface border border-lu-border">
        {children}
      </div>
    </li>
  );
}

export const RequestsTab: React.FC<RequestsTabProps> = ({ requests, isHost, currentUserId, active, onApprove, onRemove }) => {
  const gsap = useGsap();
  const [previous, setPrevious] = useState(requests);
  const [rows, setRows] = useState(requests);
  const current = new Map(requests.map((item) => [item.id, item]));

  if (requests !== previous) {
    setPrevious(requests);
    if (gsap && active && !reducedMotion()) {
      const existing = new Set(rows.map((item) => item.id));
      // O servidor confirma a remoção. A linha fica na sua posição até terminar a saída.
      setRows([...rows.map((item) => current.get(item.id) ?? item), ...requests.filter((item) => !existing.has(item.id))]);
    } else {
      setRows(requests);
    }
  }

  const removeExited = useCallback((id: string) => setRows((items) => items.filter((item) => item.id !== id)), []);

  return (
    <section aria-label={t('Pedidos da sala')} className="flex-1 min-h-0 flex flex-col">
      {rows.length === 0 ? (
        <div className="flex-1 px-5 py-6 flex flex-col items-center justify-center text-center gap-2 text-lu-muted">
          <Inbox size={26} className="opacity-60" />
          <p className="m-0 text-[14px]">{t('Nenhum pedido pendente.')}</p>
          <p className="m-0 text-[12px] text-lu-disabled max-w-[260px]">
            {t('Espectadores podem colar links no campo superior para sugerir vídeos ao Host.')}
          </p>
        </div>
      ) : (
        <ul className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-3 flex flex-col list-none m-0">
          {rows.map((item) => {
            const isAuthor = item.addedById === currentUserId;
            return (
              <RequestRow key={item.id} id={item.id} leaving={!current.has(item.id)} gsap={gsap} onExited={removeExited}>
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold truncate" title={item.title}>
                    {item.title}
                  </div>
                  <div className="text-[12px] text-lu-muted truncate">{t('Pedido por {name}', { name: item.addedBy })}</div>
                </div>

                {isHost ? (
                  <div className="flex items-center flex-none">
                    <IconButton
                      label={t('Aprovar para a fila')}
                      size={36}
                      tone="muted"
                      className="hover:text-lu-success hover:bg-lu-success/12"
                      onClick={() => onApprove?.(item, false)}
                    >
                      <Check size={15} />
                    </IconButton>
                    <IconButton label={t('Tocar agora')} size={36} onClick={() => onApprove?.(item, true)}>
                      <Play size={15} />
                    </IconButton>
                    <IconButton
                      label={t('Recusar pedido')}
                      size={36}
                      tone="muted"
                      className="hover:text-lu-error hover:bg-lu-error/12"
                      onClick={() => onRemove?.(item.id)}
                    >
                      <X size={15} />
                    </IconButton>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 flex-none">
                    <span className="px-2 py-0.5 rounded-md bg-lu-elevated border border-lu-border text-[11px] font-medium text-lu-muted whitespace-nowrap">
                      {t('Aguardando Host')}
                    </span>
                    {isAuthor && (
                      <IconButton label={t('Cancelar pedido')} size={36} tone="muted" onClick={() => onRemove?.(item.id)}>
                        <X size={15} />
                      </IconButton>
                    )}
                  </div>
                )}
              </RequestRow>
            );
          })}
        </ul>
      )}
    </section>
  );
};
