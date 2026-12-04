import React, { createContext } from 'react';
import { t } from '../../lib/i18n';
import { GhostButton, Modal, ModalHeader, PrimaryButton } from '../ui';

export interface Confirmation {
  title: string;
  action: string;
  onConfirm(): void;
  description?: string;
  danger?: boolean;
}

export const RoomConfirmationContext = createContext<(confirmation: Confirmation) => void>(() => {});

export const RoomConfirmation: React.FC<{ confirmation: Confirmation | null; onClose: () => void }> = ({ confirmation, onClose }) => (
  <Modal open={confirmation !== null} label={confirmation?.title ?? ''} onClose={onClose} width={420} alert>
    {confirmation && (
      <>
        <ModalHeader title={confirmation.title} description={confirmation.description} onClose={onClose} />
        <div className="flex flex-wrap justify-end gap-2">
          <GhostButton data-modal-initial-focus onClick={onClose}>{t('Cancelar')}</GhostButton>
          <PrimaryButton
            className={confirmation.danger ? '!bg-lu-error !text-lu-bg hover:!bg-lu-error/85' : undefined}
            onClick={() => {
              onClose();
              confirmation.onConfirm();
            }}
          >
            {confirmation.action}
          </PrimaryButton>
        </div>
      </>
    )}
  </Modal>
);
