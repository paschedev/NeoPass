'use client';

import { AlertTriangle } from 'lucide-react';
import Modal from '@/components/ui/Modal';
import {
  EVENT_TIME_ZONE,
  formatCurrency,
  formatWeekdayDateTime,
} from '@/utils/format';
import type { MyTicket } from './types';

const TITLE_ID = 'withdrawal-confirm-title';

// Confirmación del arrepentimiento: anula la compra entera, no solo la
// entrada desde la que se pidió.
export default function WithdrawalConfirmModal({
  ticket,
  withdrawing,
  onCancel,
  onConfirm,
}: {
  ticket: MyTicket | null;
  withdrawing: boolean;
  onCancel: () => void;
  onConfirm: (ticket: MyTicket) => void;
}) {
  const offer = ticket?.withdrawable;
  return (
    <Modal
      open={!!offer}
      onClose={() => {
        if (!withdrawing) onCancel();
      }}
      labelledBy={TITLE_ID}
      className="bg-neutral-900 border border-white/10 rounded-3xl w-full max-w-md shadow-2xl p-6 max-h-[75vh] md:max-h-[85vh] overflow-y-auto overscroll-contain"
    >
      {ticket && offer && (
        <div className="space-y-4">
          <div>
            <h2
              id={TITLE_ID}
              className="font-outfit text-xl font-bold text-white mb-1"
            >
              Arrepentirte de la compra
            </h2>
            <p className="text-sm text-neutral-400">
              {ticket.ticketType.event.title}
            </p>
          </div>

          <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-3 text-sm">
            <div>
              <p className="text-neutral-400 mb-1">Se anulan estas entradas</p>
              <ul className="text-white font-medium">
                {offer.tickets.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
            <div>
              <p className="text-neutral-400 mb-1">Te devuelven</p>
              <p className="text-white font-semibold text-lg tabular-nums">
                {formatCurrency(offer.totalAmount)}
              </p>
              <p className="text-neutral-400">
                Todo lo que pagaste, con el cargo de servicio incluido.
              </p>
            </div>
          </div>

          <p className="text-sm text-neutral-300">
            El organizador te lo devuelve por Mercado Pago, al mismo medio de
            pago, dentro de los 5 días. Te mandamos el código del pedido por
            correo. Podés pedirlo hasta el{' '}
            {formatWeekdayDateTime(offer.until, EVENT_TIME_ZONE)}.
          </p>

          <p className="flex items-start gap-2 text-sm text-amber-200 bg-amber-500/10 border border-amber-500/20 rounded-xl p-3">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-400" />
            No se puede deshacer: todas las entradas de la compra dejan de
            servir para entrar.
          </p>

          <div className="flex gap-3">
            <button
              type="button"
              onClick={onCancel}
              disabled={withdrawing}
              className="flex-1 py-3 rounded-xl bg-white/5 hover:bg-white/10 text-white font-medium transition-colors disabled:opacity-50"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={() => onConfirm(ticket)}
              disabled={withdrawing}
              className="flex-1 py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-medium transition-colors disabled:opacity-50"
            >
              {withdrawing ? 'Anulando...' : 'Sí, arrepentirme'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
