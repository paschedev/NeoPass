import { ARGENTINA_TIME_ZONE } from '../common/argentina-time-zone';
import { getEventPhase } from '../events/event-phase';

const HOUR_MS = 60 * 60 * 1000;

// Argentina has had no daylight saving time since 2009: its midnight is always
// 03:00 UTC.
const ARGENTINA_UTC_OFFSET_HOURS = 3;

// Days the buyer has to withdraw, counted from the day after the tickets were
// delivered (art. 6 of the Civil and Commercial Code: the first day doesn't
// count), and how long before the event the request has to come in
// (Disp. 954/2025).
export const WITHDRAWAL_DAYS = 10;
const WITHDRAWAL_MIN_HOURS_BEFORE_EVENT = 24;

const argentinaDate = new Intl.DateTimeFormat('en-US', {
  timeZone: ARGENTINA_TIME_ZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

// The first moment the buyer can no longer withdraw: midnight in Argentina at
// the end of the tenth day after the payment was approved (when its tickets
// were issued and mailed). Approved on 1/12 at any hour: until 11/12 23:59.
export function withdrawalDeadline(approvedAt: Date): Date {
  const parts: Record<string, number> = {};
  for (const { type, value } of argentinaDate.formatToParts(approvedAt)) {
    parts[type] = Number(value);
  }
  return new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day + WITHDRAWAL_DAYS + 1,
      ARGENTINA_UTC_OFFSET_HOURS,
    ),
  );
}

// The last moment the request can come in: the end of the ten days, or 24
// hours before the event, whichever comes first.
export function withdrawalUntil(approvedAt: Date, eventStart: Date): Date {
  const deadline = withdrawalDeadline(approvedAt).getTime();
  const beforeEvent =
    eventStart.getTime() - WITHDRAWAL_MIN_HOURS_BEFORE_EVENT * HOUR_MS;
  return new Date(Math.min(deadline, beforeEvent));
}

export type OrderForWithdrawalCheck = {
  userId: string;
  status: string;
  payment: { status: string; createdAt: Date } | null;
  tickets: {
    status: string;
    userId: string | null;
    isGuestList: boolean;
    freeTicketGrantId: string | null;
  }[];
  event: {
    status: string;
    startDate: Date;
    endDate: Date;
    deletedAt: Date | null;
  };
};

export type WithdrawalBlocker =
  | 'NOT_PAID'
  | 'TICKETS_CHANGED'
  | 'NOT_PURCHASED'
  | 'EVENT_CLOSED'
  | 'DEADLINE_PASSED'
  | 'TOO_CLOSE_TO_EVENT';

// Why the buyer can't withdraw from the purchase now, or null if they can:
// the order is paid, every one of its tickets is still unused and in their
// hands, none is a gift or on the guest list, the event is on, the ten days
// haven't run out (in a combined payment they count from the last part, when
// the payment was recorded) and the event is more than 24 hours away.
export function withdrawalBlocker(
  order: OrderForWithdrawalCheck,
  now: Date,
): WithdrawalBlocker | null {
  const { payment, tickets, event } = order;
  if (order.status !== 'PAID' || payment?.status !== 'APPROVED') {
    return 'NOT_PAID';
  }
  if (
    tickets.some(
      (ticket) => ticket.isGuestList || ticket.freeTicketGrantId !== null,
    )
  ) {
    return 'NOT_PURCHASED';
  }
  if (
    tickets.length === 0 ||
    tickets.some(
      (ticket) => ticket.status !== 'VALID' || ticket.userId !== order.userId,
    )
  ) {
    return 'TICKETS_CHANGED';
  }
  if (getEventPhase(event, now) === 'CLOSED') return 'EVENT_CLOSED';
  if (now >= withdrawalDeadline(payment.createdAt)) return 'DEADLINE_PASSED';
  if (now >= withdrawalUntil(payment.createdAt, event.startDate)) {
    return 'TOO_CLOSE_TO_EVENT';
  }
  return null;
}

export const WITHDRAWAL_BLOCKED_MESSAGES: Record<WithdrawalBlocker, string> = {
  NOT_PAID: 'Esta compra ya está anulada.',
  TICKETS_CHANGED:
    'Para arrepentirte, todas las entradas de la compra tienen que estar sin usar y en tu cuenta.',
  NOT_PURCHASED: 'Las entradas de regalo o de lista no tienen arrepentimiento.',
  EVENT_CLOSED: 'El evento fue eliminado, cancelado o ya terminó.',
  DEADLINE_PASSED: `Pasaron los ${WITHDRAWAL_DAYS} días para arrepentirte de esta compra.`,
  TOO_CLOSE_TO_EVENT:
    'Faltan menos de 24 horas para el evento: ya no podés arrepentirte de la compra.',
};

// "3 × General", one line per ticket type name (a name can repeat across
// batches).
export function ticketSummaryOf(
  items: { quantity: number; ticketType: { name: string } }[],
) {
  const counts = new Map<string, number>();
  for (const { quantity, ticketType } of items) {
    counts.set(ticketType.name, (counts.get(ticketType.name) ?? 0) + quantity);
  }
  return [...counts].map(([name, count]) => `${count} × ${name}`);
}

// The Mercado Pago payments to refund: the order's own, or every part of a
// combined payment.
export function operationsOf(order: {
  payment: { providerPaymentId: string | null } | null;
  paymentParts: { providerPaymentId: string }[];
}) {
  const own = order.payment?.providerPaymentId;
  return own ? [own] : order.paymentParts.map((part) => part.providerPaymentId);
}

type OrderForBuyer = Omit<OrderForWithdrawalCheck, 'event'> & {
  totalAmount: { toNumber(): number };
  orderItems: { quantity: number; ticketType: { name: string } }[];
  withdrawal: { code: string; refundedAt: Date | null } | null;
};

// What "Mis entradas" shows of the withdrawal on a ticket, only to whoever
// bought it: the one already asked for (its code and whether Mercado Pago
// already refunded it) or, if the purchase still allows it, what it voids,
// how much comes back and the last minute to ask for it.
export function withdrawalForBuyer(
  order: OrderForBuyer | null,
  event: OrderForWithdrawalCheck['event'],
  userId: string,
  now: Date,
) {
  const none = { withdrawal: null, withdrawable: null };
  if (!order || order.userId !== userId) return none;
  if (order.withdrawal) {
    return {
      withdrawal: {
        code: order.withdrawal.code,
        refunded: order.withdrawal.refundedAt !== null,
      },
      withdrawable: null,
    };
  }
  if (!order.payment || withdrawalBlocker({ ...order, event }, now)) {
    return none;
  }
  const until = withdrawalUntil(order.payment.createdAt, event.startDate);
  return {
    withdrawal: null,
    withdrawable: {
      totalAmount: order.totalAmount.toNumber(),
      tickets: ticketSummaryOf(order.orderItems),
      until: new Date(until.getTime() - 60_000).toISOString(),
    },
  };
}
