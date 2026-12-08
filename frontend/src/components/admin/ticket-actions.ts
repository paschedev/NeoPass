import { Ban, QrCode, RotateCcw, Send } from 'lucide-react';
import type { AdminAction } from './AdminActionModal';
import type { AdminTicket } from './types';

type UpdateTicket = (changes: Partial<AdminTicket>) => void;

const TOO_MANY_RESENDS =
  'Llegaste al tope de reenvíos (cambiar el QR también cuenta). Probá de nuevo en un rato.';

// Reenviar manda la misma entrada; con un QR nuevo, el que se filtró deja de
// servir. Siempre a quien la tiene, nunca a otro correo.
export function resendAction(
  ticket: AdminTicket,
  email: string,
  newQr: boolean,
): AdminAction {
  const common = {
    tone: 'safe' as const,
    withReasonAndPassword: false,
    path: `/admin/tickets/${ticket.id}/resend`,
    tooMany: TOO_MANY_RESENDS,
    onDone: () => {},
  };
  if (!newQr) {
    return {
      ...common,
      title: 'Reenviar la entrada',
      icon: Send,
      points: [`Le llega a ${email}.`, 'Es la misma entrada: el QR no cambia.'],
      confirmLabel: 'Reenviar',
      busyLabel: 'Reenviando...',
      success: `Entrada reenviada a ${email}`,
      failure: 'No pudimos reenviar la entrada',
    };
  }
  return {
    ...common,
    title: 'Cambiar el QR',
    icon: QrCode,
    body: { newQr: true },
    points: [
      'Sirve cuando alguien más vio o copió la entrada.',
      'El QR que tiene ahora deja de servir en la puerta.',
      `Le llega la entrada con el QR nuevo a ${email}.`,
    ],
    confirmLabel: 'Cambiar el QR',
    busyLabel: 'Cambiando...',
    success: `QR nuevo enviado a ${email}`,
    failure: 'No pudimos cambiar el QR',
  };
}

// Anular no mueve plata ni libera el lugar: si hay que devolver, lo hace el
// organizador desde Mercado Pago.
export function cancelAction(
  ticket: AdminTicket,
  update: UpdateTicket,
): AdminAction {
  return {
    title: `Anular la entrada ${ticket.code}`,
    icon: Ban,
    tone: 'danger',
    points: [
      'El QR deja de servir: en la puerta da inválido.',
      'No devuelve plata ni libera el lugar. Si hay que devolver, lo hace el organizador desde Mercado Pago.',
      ticket.ownerHasAccount
        ? 'Le avisamos a quien la tiene y al organizador, sin el motivo.'
        : 'Le avisamos al organizador, sin el motivo.',
      'Si fue un error, la podés reactivar.',
    ],
    confirmLabel: 'Anular',
    busyLabel: 'Anulando...',
    withReasonAndPassword: true,
    path: `/admin/tickets/${ticket.id}/cancel`,
    success: 'Entrada anulada',
    failure: 'No pudimos anular la entrada',
    onDone: ({ reason }) =>
      update({
        status: 'CANCELLED',
        cancelledByNeoPass: { at: new Date().toISOString(), reason },
      }),
  };
}

export function reactivateAction(
  ticket: AdminTicket,
  update: UpdateTicket,
): AdminAction {
  return {
    title: `Reactivar la entrada ${ticket.code}`,
    icon: RotateCcw,
    tone: 'safe',
    points: [
      'Vuelve a servir con el mismo QR.',
      ticket.ownerHasAccount
        ? 'Le avisamos a quien la tiene y al organizador.'
        : 'Le avisamos al organizador.',
    ],
    confirmLabel: 'Reactivar',
    busyLabel: 'Reactivando...',
    withReasonAndPassword: false,
    path: `/admin/tickets/${ticket.id}/reactivate`,
    success: 'Entrada reactivada',
    failure: 'No pudimos reactivar la entrada',
    onDone: () => update({ status: 'VALID', cancelledByNeoPass: null }),
  };
}
