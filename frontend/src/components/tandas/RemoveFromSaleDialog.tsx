'use client';

import { useId, useState } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import Modal from '@/components/ui/Modal';
import { apiFetch } from '@/utils/api';
import { getApiErrorMessage } from '@/utils/api-error';
import type { EventFormInput } from '@/utils/event-form';
import toast from '@/utils/toast';

// Qué impide borrarla, si algo lo impide.
function blockedDeletion(sold: number, reserved: number) {
  if (sold > 0) {
    return `Ya tiene ${sold} ${sold === 1 ? 'vendida' : 'vendidas'} y no se puede borrar. `;
  }
  return reserved > 0 ? 'Hay compras en curso y no se puede borrar. ' : '';
}

// Quita una entrada de la venta para siempre y en el momento, sin guardar el
// formulario: deja de verse en la página del evento y nadie más la compra,
// pero lo vendido sigue valiendo. Lo ofrece el tachito cuando la entrada ya
// tiene ventas o el evento está en curso.
export default function RemoveFromSaleDialog({
  eventId,
  batchIndex,
  index,
  onClose,
}: {
  eventId: string;
  batchIndex: number;
  // La entrada a quitar, o null con el diálogo cerrado.
  index: number | null;
  onClose: () => void;
}) {
  const titleId = useId();
  const { control, setValue } = useFormContext<EventFormInput>();
  const ticketTypes = useWatch({
    control,
    name: `batches.${batchIndex}.ticketTypes`,
  });
  const ticket = index === null ? undefined : ticketTypes[index];
  const [submitting, setSubmitting] = useState(false);

  const close = () => {
    if (!submitting) onClose();
  };

  const apply = async () => {
    if (index === null || !ticket?.id) return;
    setSubmitting(true);
    try {
      const response = await apiFetch(
        `/events/${eventId}/ticket-types/${ticket.id}/sale`,
        { method: 'DELETE' },
      );
      const body: unknown = await response.json();
      if (!response.ok) {
        toast.error(getApiErrorMessage(body, 'No se pudo quitar de la venta'));
        return;
      }
      const { removedFromSaleAt } = body as { removedFromSaleAt: string };
      setValue(
        `batches.${batchIndex}.ticketTypes.${index}.removedFromSaleAt`,
        removedFromSaleAt,
      );
      toast.success('Entrada quitada de la venta');
      onClose();
    } catch {
      toast.error('Error de conexión');
    } finally {
      setSubmitting(false);
    }
  };

  const sold = ticket?.sold ?? 0;

  return (
    <Modal
      open={ticket !== undefined}
      onClose={close}
      labelledBy={titleId}
      className="bg-neutral-900 border border-white/10 p-6 md:p-8 rounded-3xl w-full max-w-sm shadow-2xl"
    >
      {ticket && (
        <>
          <h2 id={titleId} className="text-xl font-bold mb-2 break-words">
            ¿Quitar «{ticket.name}» de la venta?
          </h2>
          <p className="text-sm text-neutral-400 mb-8">
            {blockedDeletion(sold, ticket.reserved ?? 0)}
            Deja de verse en la página del evento y nadie más la puede comprar.{' '}
            {sold > 0
              ? 'Las vendidas siguen valiendo y se pueden seguir mandando QR free.'
              : 'Se pueden seguir mandando QR free.'}{' '}
            No se puede deshacer.
          </p>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={close}
              disabled={submitting}
              className="flex-1 px-4 py-3 rounded-xl font-medium text-neutral-300 bg-white/5 hover:bg-white/10 transition-colors disabled:opacity-50"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={() => void apply()}
              disabled={submitting}
              className="flex-1 grid px-4 py-3 rounded-xl font-medium text-white bg-red-600 hover:bg-red-500 transition-colors disabled:opacity-50"
            >
              {/* Los dos textos ocupan el mismo lugar: el botón no cambia de tamaño. */}
              <span
                className={`col-start-1 row-start-1 ${submitting ? 'invisible' : ''}`}
                aria-hidden={submitting}
              >
                Quitar de la venta
              </span>
              <span
                className={`col-start-1 row-start-1 ${submitting ? '' : 'invisible'}`}
                aria-hidden={!submitting}
              >
                Quitando...
              </span>
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
