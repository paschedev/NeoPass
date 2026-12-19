import {
  OrderForWithdrawalCheck,
  withdrawalBlocker,
  withdrawalDeadline,
  withdrawalUntil,
} from './withdrawal-window';

const BUYER = 'buyer-1';

// Pago aprobado el martes 1/12 a las 15:00 en Argentina.
const APPROVED_AT = new Date('2026-12-01T15:00:00-03:00');

function order(
  overrides: Partial<OrderForWithdrawalCheck> = {},
): OrderForWithdrawalCheck {
  return {
    userId: BUYER,
    status: 'PAID',
    payment: { status: 'APPROVED', createdAt: APPROVED_AT },
    tickets: [1, 2, 3].map(() => ({
      status: 'VALID',
      userId: BUYER,
      isGuestList: false,
      freeTicketGrantId: null,
    })),
    event: {
      status: 'PUBLISHED',
      startDate: new Date('2027-01-20T23:00:00-03:00'),
      endDate: new Date('2027-01-21T06:00:00-03:00'),
      deletedAt: null,
    },
    ...overrides,
  };
}

const at = (iso: string) => new Date(iso);

describe('withdrawalDeadline', () => {
  it('el día de la aprobación no cuenta: el plazo vence al terminar el día 10 en Argentina', () => {
    expect(withdrawalDeadline(APPROVED_AT)).toEqual(
      at('2026-12-12T00:00:00-03:00'),
    );
  });

  it('cuenta el día de Argentina aunque en UTC ya sea el siguiente', () => {
    expect(withdrawalDeadline(at('2026-12-01T23:30:00-03:00'))).toEqual(
      at('2026-12-12T00:00:00-03:00'),
    );
  });

  it('pasa de mes', () => {
    expect(withdrawalDeadline(at('2026-12-25T10:00:00-03:00'))).toEqual(
      at('2027-01-05T00:00:00-03:00'),
    );
  });
});

describe('withdrawalUntil', () => {
  it('es el fin de los 10 días si el evento está lejos', () => {
    expect(
      withdrawalUntil(APPROVED_AT, at('2027-01-20T23:00:00-03:00')),
    ).toEqual(at('2026-12-12T00:00:00-03:00'));
  });

  it('son 24 horas antes del evento si llega primero', () => {
    expect(
      withdrawalUntil(APPROVED_AT, at('2026-12-05T23:00:00-03:00')),
    ).toEqual(at('2026-12-04T23:00:00-03:00'));
  });
});

describe('withdrawalBlocker', () => {
  it('pagado el 1/12 a las 15:00: el 11/12 a las 23:59 se puede y el 12/12 a las 00:00 ya no', () => {
    expect(withdrawalBlocker(order(), at('2026-12-11T23:59:00-03:00'))).toBe(
      null,
    );
    expect(withdrawalBlocker(order(), at('2026-12-12T00:00:00-03:00'))).toBe(
      'DEADLINE_PASSED',
    );
  });

  it('con el evento a 23 horas no se puede; a 25 horas, sí', () => {
    const now = at('2026-12-03T12:00:00-03:00');
    const startingIn = (hours: number) =>
      order({
        event: {
          ...order().event,
          startDate: new Date(now.getTime() + hours * 3_600_000),
        },
      });

    expect(withdrawalBlocker(startingIn(23), now)).toBe('TOO_CLOSE_TO_EVENT');
    expect(withdrawalBlocker(startingIn(25), now)).toBe(null);
  });

  const now = at('2026-12-03T12:00:00-03:00');
  const ticketWith = (change: object) => {
    const base = order();
    return order({
      tickets: [{ ...base.tickets[0], ...change }, ...base.tickets.slice(1)],
    });
  };

  it('una entrada transferida o usada frena toda la compra', () => {
    expect(withdrawalBlocker(ticketWith({ userId: 'otra' }), now)).toBe(
      'TICKETS_CHANGED',
    );
    expect(withdrawalBlocker(ticketWith({ status: 'USED' }), now)).toBe(
      'TICKETS_CHANGED',
    );
  });

  it('una entrada de regalo o de lista no tiene arrepentimiento', () => {
    expect(withdrawalBlocker(ticketWith({ isGuestList: true }), now)).toBe(
      'NOT_PURCHASED',
    );
    expect(
      withdrawalBlocker(ticketWith({ freeTicketGrantId: 'grant-1' }), now),
    ).toBe('NOT_PURCHASED');
  });

  it.each([
    ['eliminado', { deletedAt: at('2026-12-02T10:00:00-03:00') }],
    ['cancelado', { status: 'CANCELLED' }],
    ['finalizado', { status: 'FINISHED' }],
    ['terminado por fecha', { endDate: at('2026-12-02T06:00:00-03:00') }],
  ])('un evento %s no tiene arrepentimiento', (_, change) => {
    expect(
      withdrawalBlocker(order({ event: { ...order().event, ...change } }), now),
    ).toBe('EVENT_CLOSED');
  });

  it('una compra anulada o con el pago devuelto ya no se puede anular', () => {
    expect(withdrawalBlocker(order({ status: 'CANCELLED' }), now)).toBe(
      'NOT_PAID',
    );
    expect(
      withdrawalBlocker(
        order({ payment: { status: 'REFUNDED', createdAt: APPROVED_AT } }),
        now,
      ),
    ).toBe('NOT_PAID');
  });
});
