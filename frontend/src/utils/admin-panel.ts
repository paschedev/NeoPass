import { getEventPhase } from './event-edit';

export const ADMIN_TABS = ['eventos', 'tickets', 'usuarios'] as const;
export type AdminTab = (typeof ADMIN_TABS)[number];

// Cualquier otro valor en la URL abre Eventos.
export function parseAdminTab(value: string | null): AdminTab {
  return ADMIN_TABS.find((tab) => tab === value) ?? 'eventos';
}

// La pestaña y la búsqueda van en la URL: el botón de atrás vuelve a la
// anterior y un link lleva a una búsqueda ya hecha.
export function adminPanelUrl(tab: AdminTab, q: string): string {
  const params = new URLSearchParams({ tab });
  if (q) params.set('q', q);
  return `/panel/admin?${params}`;
}

const ROLE_LABELS: Record<string, string> = {
  ADMIN: 'ADMIN',
  ORGANIZER: 'Organizador',
  CUSTOMER: 'Comprador',
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

// Cómo entra una cuenta, para soporte ("no me acuerdo si entraba con Google").
export function accessText(user: {
  hasPassword: boolean;
  hasGoogle: boolean;
}): string {
  if (user.hasPassword && user.hasGoogle) return 'Contraseña y Google';
  if (user.hasPassword) return 'Contraseña';
  if (user.hasGoogle) return 'Google';
  return 'Sin contraseña ni Google';
}

// "3 eventos · 1 entrada".
export function holdingsText(user: {
  eventCount: number;
  ticketCount: number;
}): string {
  const count = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  return `${count(user.eventCount, 'evento', 'eventos')} · ${count(user.ticketCount, 'entrada', 'entradas')}`;
}

// "7/12/2026", en la hora local del navegador.
export function formatDate(value: string): string {
  return new Intl.DateTimeFormat('es-AR', {
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
  }).format(new Date(value));
}

interface TicketState {
  status: string;
  event: {
    status: string;
    startDate: string;
    endDate: string;
    deletedAt: string | null;
  };
}

// Espejo del backend: reenviar, cambiar el QR o anular solo tiene sentido con
// una entrada que todavía deja entrar.
export function canResendTicket(ticket: TicketState, now: Date): boolean {
  return (
    ticket.status === 'VALID' && getEventPhase(ticket.event, now) !== 'CLOSED'
  );
}

// Espejo del backend: solo vuelve lo que anuló NeoPass, si nadie más la anuló
// (el organizador, un QR free) ni la devolvió, y si el evento sigue abierto.
export function canReactivateTicket(
  ticket: TicketState & {
    cancelledByNeoPass: unknown;
    origin: { type: string; cancelledByOrganizer?: boolean } | null;
  },
  now: Date,
): boolean {
  return (
    ticket.status === 'CANCELLED' &&
    ticket.cancelledByNeoPass !== null &&
    !ticket.origin?.cancelledByOrganizer &&
    getEventPhase(ticket.event, now) !== 'CLOSED'
  );
}
