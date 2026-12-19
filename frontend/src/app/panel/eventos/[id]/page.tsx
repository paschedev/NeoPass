'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import EventDetailHeader from '@/components/panel/event-detail/EventDetailHeader';
import EventSalesView from '@/components/panel/event-detail/EventSalesView';
import Withdrawals from '@/components/panel/event-detail/Withdrawals';
import PromoterPayouts from '@/components/panel/event-detail/PromoterPayouts';
import FreeTickets from '@/components/panel/event-detail/FreeTickets';
import CheckInProgress from '@/components/panel/event-detail/CheckInProgress';
import AttendeeList from '@/components/panel/event-detail/AttendeeList';
import CoOrganizers from '@/components/panel/event-detail/CoOrganizers';
import EventActivity from '@/components/panel/event-detail/EventActivity';
import LockedSection from '@/components/panel/event-detail/LockedSection';
import type {
  EventSales,
  PurchaseWithdrawal,
  TeamEvent,
} from '@/components/panel/event-detail/types';
import { apiFetch } from '@/utils/api';
import { can } from '@/utils/co-organizers';
import { getEventPhase } from '@/utils/event-edit';
import {
  freeTicketsBlockedReason,
  freeTicketTypeOptions,
} from '@/utils/free-tickets';

// Las ventas, con los arrepentimientos (null si no se pudieron cargar).
type Sales = { sales: EventSales; withdrawals: PurchaseWithdrawal[] | null };

type Loaded =
  | { state: 'loading' }
  | { state: 'ready'; event: TeamEvent; sales: Sales | null }
  | { state: 'missing' }
  | { state: 'failed' };

async function loadWithdrawals(id: string) {
  const res = await apiFetch(`/events/organizer/${id}/withdrawals`);
  return res.ok ? ((await res.json()) as PurchaseWithdrawal[]) : null;
}

// Primero el evento con lo que puede hacer quien lo abre; las ventas y los
// arrepentimientos, solo si las puede ver, juntos para que la página no salte.
async function loadEvent(id: string): Promise<Loaded> {
  const res = await apiFetch(`/events/organizer/${id}`);
  // Un evento ajeno (403) o inexistente (404) se ve igual.
  if (res.status === 403 || res.status === 404) return { state: 'missing' };
  if (!res.ok) throw new Error(`GET event ${res.status}`);
  const event = (await res.json()) as TeamEvent;
  if (!can(event.access, 'VIEW_SALES')) {
    return { state: 'ready', event, sales: null };
  }
  const [salesRes, withdrawals] = await Promise.all([
    apiFetch(`/events/organizer/${id}/sales`),
    loadWithdrawals(id).catch((error: unknown) => {
      console.error(error);
      return null;
    }),
  ]);
  if (!salesRes.ok) throw new Error(`GET sales ${salesRes.status}`);
  return {
    state: 'ready',
    event,
    sales: { sales: (await salesRes.json()) as EventSales, withdrawals },
  };
}

// Detalle del evento para quien lo organiza o lo co-organiza: ventas, ingreso
// en puerta, RRPP, QR free, público y, solo para el dueño,
// co-organizadores e historial. Un co-organizador ve bloqueado lo que no
// tiene permitido.
export default function EventDetailPage() {
  const { id } = useParams();
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    loadEvent(String(id))
      .catch((error: unknown): Loaded => {
        console.error(error);
        return { state: 'failed' };
      })
      .then((result) => {
        if (current) setLoaded(result);
      });
    return () => {
      current = false;
    };
  }, [id, attempt]);

  return (
    <div className="max-w-5xl mx-auto px-4 md:px-0 pt-8 md:pt-12 pb-24 md:pb-12">
      {loaded.state === 'loading' && (
        <p className="text-center py-20 text-neutral-400">
          Cargando el evento...
        </p>
      )}
      {loaded.state === 'missing' && (
        <p className="text-center py-20 text-neutral-400">
          No encontramos este evento.
        </p>
      )}
      {loaded.state === 'failed' && (
        <div className="text-center py-20 space-y-4">
          <p className="text-neutral-400">No pudimos cargar el evento.</p>
          <button
            type="button"
            onClick={() => {
              setLoaded({ state: 'loading' });
              setAttempt((count) => count + 1);
            }}
            className="bg-white/10 hover:bg-white/20 text-white px-5 py-2.5 rounded-xl text-sm font-medium transition-colors"
          >
            Reintentar
          </button>
        </div>
      )}
      {loaded.state === 'ready' && (
        <EventSections event={loaded.event} sales={loaded.sales} />
      )}
    </div>
  );
}

function EventSections({
  event,
  sales,
}: {
  event: TeamEvent;
  sales: Sales | null;
}) {
  const { access } = event;
  const phase = getEventPhase(event, new Date());
  const open = phase !== 'CLOSED';
  // Un co-organizador ve solo los tipos que puede regalar.
  const ticketTypes = freeTicketTypeOptions(
    event.ticketBatches,
    access.freeTicketTypes,
  );

  return (
    <div className="space-y-10">
      <EventDetailHeader
        event={event}
        access={access}
        ticketsSold={sales?.sales.totals.sold ?? 0}
      />
      {sales ? (
        <>
          <EventSalesView sales={sales.sales} />
          <Withdrawals withdrawals={sales.withdrawals} />
        </>
      ) : (
        <LockedSection title="Ventas" permission="VIEW_SALES" />
      )}
      <CheckInProgress eventId={event.id} live={phase === 'IN_PROGRESS'} />
      {can(access, 'MANAGE_STAFF') ? (
        <PromoterPayouts
          eventId={event.id}
          inviteEvent={open ? { id: event.id, title: event.title } : undefined}
          canGrantFreeTickets={access.role === 'OWNER'}
        />
      ) : (
        <LockedSection title="RRPP" permission="MANAGE_STAFF" />
      )}
      {can(access, 'SEND_FREE_TICKETS') ? (
        <FreeTickets
          eventId={event.id}
          event={event}
          ticketTypes={ticketTypes}
          sendBlockedReason={freeTicketsBlockedReason(
            event,
            ticketTypes.length,
            new Date(),
            access.freeTicketTypes !== null,
          )}
          limit={access.freeTicketLimit}
          ownerId={access.role === 'OWNER' ? event.organizerId : null}
        />
      ) : (
        <LockedSection title="QR free" permission="SEND_FREE_TICKETS" />
      )}
      {can(access, 'VIEW_ATTENDEES') ? (
        <AttendeeList eventId={event.id} />
      ) : (
        <LockedSection title="Público" permission="VIEW_ATTENDEES" />
      )}
      {access.role === 'OWNER' && (
        <>
          <CoOrganizers event={event} canInvite={open} />
          <EventActivity eventId={event.id} />
        </>
      )}
    </div>
  );
}
