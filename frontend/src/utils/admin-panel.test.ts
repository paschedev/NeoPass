import { describe, expect, it } from 'vitest';
import {
  accessText,
  adminPanelUrl,
  canReactivateTicket,
  canResendTicket,
  holdingsText,
  parseAdminTab,
} from './admin-panel';

const HOUR_MS = 60 * 60 * 1000;
const now = new Date('2026-10-14T15:00:00.000Z');
const at = (hours: number) =>
  new Date(now.getTime() + hours * HOUR_MS).toISOString();

const ticket = (overrides = {}, event = {}) => ({
  status: 'VALID' as const,
  event: {
    status: 'PUBLISHED',
    startDate: at(24),
    endDate: at(30),
    deletedAt: null,
    ...event,
  },
  ...overrides,
});

describe('adminPanelUrl', () => {
  it('deja la pestaña y la búsqueda en la URL', () => {
    expect(adminPanelUrl('tickets', 'ana@example.com')).toBe(
      '/panel/admin?tab=tickets&q=ana%40example.com',
    );
  });

  it('sin búsqueda deja solo la pestaña', () => {
    expect(adminPanelUrl('eventos', '')).toBe('/panel/admin?tab=eventos');
  });
});

describe('canResendTicket', () => {
  it('una entrada válida de un evento que no terminó se puede reenviar', () => {
    expect(canResendTicket(ticket(), now)).toBe(true);
    expect(
      canResendTicket(ticket({}, { startDate: at(-1), endDate: at(5) }), now),
    ).toBe(true);
  });

  it.each(['USED', 'CANCELLED', 'REFUNDED'] as const)(
    'una entrada %s no se reenvía',
    (status) => {
      expect(canResendTicket(ticket({ status }), now)).toBe(false);
    },
  );

  it.each([
    ['eliminado', { deletedAt: at(-1) }],
    ['finalizado', { status: 'FINISHED' }],
    ['cancelado', { status: 'CANCELLED' }],
    ['que ya pasó su fin', { startDate: at(-8), endDate: at(-2) }],
  ])('la entrada de un evento %s no se reenvía', (_, event) => {
    expect(canResendTicket(ticket({}, event), now)).toBe(false);
  });
});

describe('parseAdminTab', () => {
  it.each([
    ['tickets', 'tickets'],
    ['usuarios', 'usuarios'],
    ['eventos', 'eventos'],
    [null, 'eventos'],
    ['otra-cosa', 'eventos'],
  ])('%s abre %s', (value, expected) => {
    expect(parseAdminTab(value)).toBe(expected);
  });
});

describe('canReactivateTicket', () => {
  const cancelled = (overrides = {}, event = {}) => ({
    ...ticket({ status: 'CANCELLED' }, event),
    cancelledByNeoPass: { at: at(-1), reason: 'Reventa' },
    origin: null,
    ...overrides,
  });

  it('se reactiva lo que anuló NeoPass si el evento sigue abierto', () => {
    expect(canReactivateTicket(cancelled(), now)).toBe(true);
  });

  it.each([
    ['la anuló otro (el organizador)', { cancelledByNeoPass: null }],
    [
      'el organizador anuló después su QR free',
      { origin: { type: 'FREE', cancelledByOrganizer: true } },
    ],
    ['se devolvió el pago', { status: 'REFUNDED' }],
  ])('no se reactiva si %s', (_, overrides) => {
    expect(canReactivateTicket(cancelled(overrides), now)).toBe(false);
  });

  it('no se reactiva la de un evento que terminó', () => {
    expect(
      canReactivateTicket(
        cancelled({}, { startDate: at(-8), endDate: at(-2) }),
        now,
      ),
    ).toBe(false);
  });
});

describe('fichas de usuarios', () => {
  it.each([
    [{ hasPassword: true, hasGoogle: true }, 'Contraseña y Google'],
    [{ hasPassword: true, hasGoogle: false }, 'Contraseña'],
    [{ hasPassword: false, hasGoogle: true }, 'Google'],
    [{ hasPassword: false, hasGoogle: false }, 'Sin contraseña ni Google'],
  ])('cómo entra: %o', (user, expected) => {
    expect(accessText(user)).toBe(expected);
  });

  it('cuenta eventos y entradas en singular o plural', () => {
    expect(holdingsText({ eventCount: 1, ticketCount: 0 })).toBe(
      '1 evento · 0 entradas',
    );
    expect(holdingsText({ eventCount: 3, ticketCount: 1 })).toBe(
      '3 eventos · 1 entrada',
    );
  });
});
