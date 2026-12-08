import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  EventsRepository,
  InvitationAnswer,
} from './repositories/events.repository';
import { UserRepository } from '../auth/repositories/user.repository';
import { ConfigService } from '@nestjs/config';
import {
  EventPermission,
  StaffRole,
  Prisma,
  TicketStatus,
} from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import {
  ChangedEvent,
  EventChanges,
} from '../notifications/event-change-notices';
import { buildRevenueChart, CHART_DAYS } from './revenue-chart';
import { getBatchSaleStatus, isOnSale } from './batch-sale-status';
import { publicAvailability } from './ticket-availability';
import { getEventPhase } from './event-phase';
import { buildEventSales } from './event-sales';
import {
  attendeesCsv,
  exportActivitySummary,
  summarizeCheckIns,
} from './attendees';
import { toPaymentRecord } from './promoter-payment-record';
import { buildStaffOverview } from './staff-overview';
import { buildMyStaff } from './my-staff';
import { PromoterClicksService } from './promoter-clicks.service';
import { hasUsableMercadoPagoToken } from '../payments/mercadopago-token';
import { planBatchChanges } from './batch-changes';
import { isOwnFlyerUrl } from './flyer-url';
import { BatchSaleAction, planBatchSaleAction } from './batch-sale-action';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { BatchDto } from './dto/batch.dto';
import { EventLocationDto } from './dto/event-location.dto';
import { RegisterPromoterPaymentDto } from './dto/register-promoter-payment.dto';
import { ListAttendeesQueryDto } from './dto/list-attendees-query.dto';
import { AddStaffDto } from './dto/add-staff.dto';
import { UpdatePromoterFreeTicketsDto } from './dto/update-promoter-free-tickets.dto';
import {
  coOrganizerTerms,
  describePermissions,
  permissionsError,
} from './co-organizers';
import { formatPesos } from '../common/amounts';
import { organizerDisplayName } from '../common/organizer-name';
import {
  assertPermission,
  canDo,
  EventAccessService,
} from './event-access.service';
import {
  batchChangesSummary,
  changedEventInfo,
  describeBatchChanges,
  eventUpdateSummary,
  statusChange,
  ticketHolderChanges,
} from './event-changes';
import { ActivityEntry } from './event-activity';
import {
  allowedFreeTicketBatches,
  freeTicketsUpTo,
  pickFreeTicketTypes,
} from './free-ticket-types';
import {
  promoterFreeTicketTerms,
  promoterFreeTicketsNotice,
} from './promoter-free-tickets';
import { splitServiceFee } from '../orders/service-fee-split';
import { SearchIndexingService } from '../search-indexing/search-indexing.service';

// Role names as the organizer reads them (errors and notices in their panel).
const STAFF_ROLE_LABEL: Record<StaffRole, string> = {
  PROMOTER: 'promotor',
  SCANNER: 'scanner',
  MANAGER: 'co-organizador',
};

// The invitee reads it first: "RRPP" is what their panel is called.
const INVITED_ROLE_LABEL: Record<StaffRole, string> = {
  ...STAFF_ROLE_LABEL,
  PROMOTER: 'promotor (RRPP)',
};

// A free ticket belongs to no account: its attendee is whoever it was sent to.
const toAttendee = (ticket: {
  status: TicketStatus;
  usedAt: Date | null;
  user: { name: string } | null;
  freeTicketGrant: { recipientName: string | null } | null;
  ticketType: { name: string; batch: { name: string } | null };
}) => ({
  name: ticket.user?.name ?? ticket.freeTicketGrant?.recipientName ?? null,
  ticketType: ticket.ticketType.name,
  batch: ticket.ticketType.batch?.name ?? null,
  status: ticket.status,
  checkedInAt: ticket.usedAt,
  freeTicket: ticket.freeTicketGrant !== null,
});

function assertEndAfterStart(startDate: Date, endDate: Date) {
  if (endDate <= startDate) {
    throw new BadRequestException(
      'La fecha de fin tiene que ser posterior a la de inicio',
    );
  }
}

type EventForEdit = {
  status: string;
  startDate: Date;
  endDate: Date;
  deletedAt: Date | null;
  venueName: string | null;
  venueAddress: string | null;
  venueCity: string | null;
  latitude: number | null;
  longitude: number | null;
  venuePlaceId: string | null;
};

// The map location is both coordinates or none: a single one, or one cleared
// without the other, would leave the event pointing nowhere. A Google place
// comes with its point.
function assertCompleteLocation({
  latitude,
  longitude,
  venuePlaceId,
}: EventLocationDto) {
  const sent = [latitude, longitude].filter((value) => value !== undefined);
  const complete =
    sent.length === 0 ||
    (sent.length === 2 && (latitude === null) === (longitude === null));
  if (!complete) {
    throw new BadRequestException(
      'La ubicación en el mapa necesita latitud y longitud',
    );
  }
  if (venuePlaceId && (latitude == null || longitude == null)) {
    throw new BadRequestException(
      'El lugar elegido en el mapa necesita su latitud y longitud',
    );
  }
}

// Finished, cancelled and deleted events are read only; an event whose end
// already passed counts as finished even before the cron marks it.
function assertEditable(event: EventForEdit, now: Date) {
  const phase = getEventPhase(event, now);
  if (phase === 'CLOSED') {
    throw new ConflictException(
      event.deletedAt
        ? 'Un evento eliminado no se puede editar'
        : event.status === 'CANCELLED'
          ? 'Un evento cancelado no se puede editar'
          : 'Un evento finalizado no se puede editar',
    );
  }
  return phase;
}

const VENUE_FIELDS = [
  'venueName',
  'venueAddress',
  'venueCity',
  'latitude',
  'longitude',
  'venuePlaceId',
] as const;

const BATCHES_LOCKED_MESSAGE =
  'El evento ya empezó: las tandas no se pueden cambiar (la venta sigue)';

const ALREADY_APPLIED_MESSAGE: Record<BatchSaleAction, string> = {
  END: 'La venta de esta tanda ya está finalizada',
  REOPEN: 'La venta de esta tanda no está finalizada',
  HIDE: 'La tanda ya está oculta',
  SHOW: 'La tanda ya está visible',
};

const TICKET_TYPE_OFF_SALE_MESSAGE = 'Esa entrada ya no está a la venta';

const BATCH_SALE_SUMMARY: Record<BatchSaleAction, (name: string) => string> = {
  END: (name) => `Finalizó la venta de "${name}".`,
  REOPEN: (name) => `Reabrió la venta de "${name}".`,
  HIDE: (name) => `Ocultó la tanda "${name}".`,
  SHOW: (name) => `Mostró la tanda "${name}".`,
};

// What an edit leaves in the event history: the info and status in one line,
// the batches in another, and nothing when nothing changed.
function editActivity(
  who: Pick<ActivityEntry, 'eventId' | 'actorId'>,
  eventSummary: string | null,
  batchChanges: string[],
): ActivityEntry[] {
  return [
    ...(eventSummary
      ? [{ ...who, type: 'EVENT_UPDATED' as const, summary: eventSummary }]
      : []),
    ...(batchChanges.length > 0
      ? [
          {
            ...who,
            type: 'BATCHES_UPDATED' as const,
            summary: batchChangesSummary(batchChanges),
          },
        ]
      : []),
  ];
}

// Once the event starts, buyers already hold tickets for its start and venue:
// only texts and the image change, the end can only move later and the
// batches stay as they are while they keep selling. Unchanged values are fine.
function assertInProgressChanges(event: EventForEdit, changes: UpdateEventDto) {
  const changesStart =
    changes.startDate !== undefined &&
    new Date(changes.startDate).getTime() !== event.startDate.getTime();
  const changesVenue = VENUE_FIELDS.some(
    (field) => changes[field] !== undefined && changes[field] !== event[field],
  );
  if (changesStart || changesVenue) {
    throw new ConflictException(
      'El evento ya empezó: el inicio y el lugar no se pueden cambiar',
    );
  }
  if (changes.batches) throw new ConflictException(BATCHES_LOCKED_MESSAGE);
  if (changes.endDate && new Date(changes.endDate) < event.endDate) {
    throw new BadRequestException(
      'El evento ya empezó: el fin solo se puede extender',
    );
  }
}

type TeamEvent = NonNullable<Awaited<ReturnType<EventsRepository['findOne']>>>;

const hideSales = <T extends { sold: number; reserved: number }>({
  sold,
  reserved,
  ...ticketType
}: T) => ticketType;

// How many tickets were sold or reserved is part of the sales.
const withoutSales = (event: TeamEvent) => ({
  ...event,
  ticketTypes: event.ticketTypes.map(hideSales),
  ticketBatches: event.ticketBatches.map((batch) => ({
    ...batch,
    ticketTypes: batch.ticketTypes.map(hideSales),
  })),
});

type ExistingBatch = { id: string; ticketTypes: { id: string }[] };
type ExistingBatchWithSales = {
  ticketTypes: {
    id: string;
    name: string;
    price: Prisma.Decimal;
    stock: number;
    sold: number;
    reserved: number;
    removedFromSaleAt: Date | null;
  }[];
};

// A ticket type taken off sale stays as a record of what it sold: it is sent
// back as it is, or it is not sent at all (and then it is deleted, which the
// orders pointing to it may still forbid).
function assertRemovedTypesUnchanged(
  existing: ExistingBatchWithSales[],
  incoming: BatchDto[],
) {
  const removed = new Map(
    existing
      .flatMap((batch) => batch.ticketTypes)
      .filter((ticketType) => !isOnSale(ticketType))
      .map((ticketType) => [ticketType.id, ticketType]),
  );
  for (const ticketType of incoming.flatMap((batch) => batch.ticketTypes)) {
    const before = ticketType.id ? removed.get(ticketType.id) : undefined;
    if (
      before &&
      (ticketType.name !== before.name ||
        ticketType.stock !== before.stock ||
        !before.price.equals(ticketType.price))
    ) {
      throw new ConflictException(
        `"${before.name}" ya no está a la venta: no se puede editar`,
      );
    }
  }
}

type BatchWindow = {
  id?: string;
  name: string;
  publishAt?: string | Date | null;
  closeAt?: string | Date | null;
};

// A batch sells from publishAt to closeAt, or to the end of the event. A closeAt
// in the past is allowed: that is how an organizer ends a sale right now. A new
// publishAt can't be in the past, but a stored one is kept while it sells.
function assertBatchWindows(
  batches: BatchWindow[],
  stored: { id: string; publishAt: Date | null }[],
  eventEndDate: Date,
  now: Date,
) {
  const storedStart = new Map(
    stored.map((batch) => [batch.id, batch.publishAt?.getTime() ?? null]),
  );
  for (const batch of batches) {
    const publishAt = batch.publishAt ? new Date(batch.publishAt) : null;
    const closeAt = batch.closeAt ? new Date(batch.closeAt) : null;
    if (closeAt && closeAt > eventEndDate) {
      throw new BadRequestException(
        `La venta de "${batch.name}" no puede terminar después del evento`,
      );
    }
    if (publishAt && publishAt >= (closeAt ?? eventEndDate)) {
      throw new BadRequestException(
        closeAt
          ? `En "${batch.name}", el inicio de venta tiene que ser anterior al fin de venta`
          : `La venta de "${batch.name}" tiene que empezar antes de que termine el evento`,
      );
    }
    const keepsStoredStart =
      batch.id !== undefined &&
      storedStart.get(batch.id) === (publishAt?.getTime() ?? null);
    if (publishAt && publishAt < now && !keepsStoredStart) {
      throw new BadRequestException(
        `El inicio de venta de "${batch.name}" ya pasó`,
      );
    }
  }
}

// Batch and ticket type IDs come from the client: each one has to belong to the
// event being edited (and each ticket type to its batch) before anything is written.
function assertOwnBatchIds(
  existing: ExistingBatch[],
  incoming: BatchDto[] = [],
) {
  const typeIdsByBatch = new Map(
    existing.map((batch) => [
      batch.id,
      new Set(batch.ticketTypes.map((ticketType) => ticketType.id)),
    ]),
  );
  for (const batch of incoming) {
    const ownTypeIds = batch.id
      ? typeIdsByBatch.get(batch.id)
      : new Set<string>();
    const hasForeignType = batch.ticketTypes.some(
      (ticketType) => ticketType.id && !ownTypeIds?.has(ticketType.id),
    );
    if (!ownTypeIds || hasForeignType) {
      throw new ForbiddenException(
        'No tenés permiso sobre esa tanda o entrada',
      );
    }
  }
}

@Injectable()
export class EventsService {
  private readonly cloudinaryUrl: string;
  private readonly logger = new Logger(EventsService.name);

  constructor(
    private readonly eventsRepository: EventsRepository,
    private readonly userRepository: UserRepository,
    private readonly notificationsService: NotificationsService,
    private readonly promoterClicks: PromoterClicksService,
    private readonly eventAccess: EventAccessService,
    private readonly searchIndexing: SearchIndexingService,
    config: ConfigService,
  ) {
    this.cloudinaryUrl = config.getOrThrow<string>('CLOUDINARY_URL');
  }

  private assertOwnFlyer(imageUrl: string | undefined) {
    if (
      imageUrl !== undefined &&
      !isOwnFlyerUrl(imageUrl, this.cloudinaryUrl)
    ) {
      throw new BadRequestException('Subí el flyer desde NeoPass');
    }
  }

  async findPublicPage(page: number, limit: number) {
    const { items, total } = await this.eventsRepository.findPublicPage(
      new Date(),
      (page - 1) * limit,
      limit,
    );
    return { items, total, page, limit };
  }

  async findOne(id: string, rppId?: string, visitorIp?: string) {
    // Drafts, cancelled and finished events are not public; organizers use
    // GET /events/organizer/:id instead.
    const event = await this.eventsRepository.findPublicById(id, new Date());
    if (!event) throw new NotFoundException('Evento no encontrado');

    if (rppId && visitorIp) {
      await this.promoterClicks.register(event.id, rppId, visitorIp);
    }

    // Buyers see upcoming, on sale and sold out batches, without the ticket
    // types taken off sale. Instead of the stock counters, each ticket type
    // says whether it is running out and how many tickets fit in one order:
    // never how many are left.
    const now = new Date();
    const ticketBatches = event.ticketBatches
      .map(({ isVisible, ticketTypes, ...batch }) => ({
        ...batch,
        saleStatus: getBatchSaleStatus(
          { ...batch, isVisible, ticketTypes },
          event.endDate,
          now,
        ),
        ticketTypes: ticketTypes
          .filter(isOnSale)
          .map(
            ({
              stock,
              sold,
              reserved,
              removedFromSaleAt: _removedFromSaleAt,
              ...ticketType
            }) => ({
              ...ticketType,
              ...publicAvailability({ stock, sold, reserved }),
            }),
          ),
      }))
      .filter(
        ({ saleStatus }) => saleStatus !== 'HIDDEN' && saleStatus !== 'ENDED',
      );
    // The buyer sees only what they pay on top of the tickets: NeoPass's fee
    // and the organizer's Mercado Pago rate stay out of the public page.
    const { organizer, neoPassFeePercentage, ...publicEvent } = event;
    const { buyerPercentage } = splitServiceFee(
      neoPassFeePercentage,
      organizer.mercadoPagoFeeRate,
    );
    return {
      ...publicEvent,
      buyerFeePercentage: buyerPercentage,
      organizerName: organizerDisplayName(organizer),
      ticketBatches,
    };
  }

  async create(userId: string, data: CreateEventDto) {
    const { batches, ...eventData } = data;
    const user = await this.userRepository.findById(userId);

    if (!user) throw new BadRequestException('Usuario no encontrado');
    if (!hasUsableMercadoPagoToken(user, new Date())) {
      throw new BadRequestException(
        'Vinculá Mercado Pago antes de crear un evento',
      );
    }
    this.assertOwnFlyer(data.imageUrl);
    assertOwnBatchIds([], batches);
    assertCompleteLocation(data);
    const startDate = new Date(data.startDate);
    if (startDate <= new Date()) {
      throw new BadRequestException('La fecha de inicio tiene que ser futura');
    }
    const endDate = new Date(data.endDate);
    assertEndAfterStart(startDate, endDate);
    assertBatchWindows(batches, [], endDate, new Date());

    const created = await this.eventsRepository.createWithBatches(
      { ...eventData, organizerId: userId },
      planBatchChanges([], batches),
    );
    await this.searchIndexing.eventChanged(created.id, [created.status]);
    return created;
  }

  // The event in any status, for its owner or an accepted co-organizer with
  // the permission (when one is needed).
  private async findForTeam(
    id: string,
    userId: string,
    permission?: EventPermission,
  ) {
    const access = permission
      ? await this.eventAccess.assertCan(id, userId, permission)
      : await this.eventAccess.getAccess(id, userId);
    const event = await this.eventsRepository.findOne(id);
    if (!event) throw new NotFoundException('Evento no encontrado');
    return { access, event };
  }

  // For the edit and detail screens, with what the user can do on the event.
  async findOneForTeam(id: string, userId: string) {
    const { access, event } = await this.findForTeam(id, userId);
    const seesSales =
      canDo(access, 'VIEW_SALES') || canDo(access, 'MANAGE_BATCHES');
    return {
      ...(seesSales ? event : withoutSales(event)),
      access: {
        role: access.role,
        permissions: access.permissions,
        freeTicketLimit: access.freeTicketLimit,
        freeTicketTypes: access.freeTicketTypes,
      },
    };
  }

  async update(id: string, userId: string, changes: UpdateEventDto) {
    const { batches, ...eventData } = changes;
    const { access, event } = await this.findForTeam(id, userId);
    const infoChanges = changedEventInfo(event, changes);
    const batchChanges = batches
      ? describeBatchChanges(event.ticketBatches, batches)
      : [];
    const newStatus = statusChange(event, changes);
    const holderChanges = ticketHolderChanges(event, changes);
    if (infoChanges.length > 0) assertPermission(access, 'EDIT_EVENT');
    if (batchChanges.length > 0) assertPermission(access, 'MANAGE_BATCHES');
    if (newStatus && access.role !== 'OWNER') {
      throw new ForbiddenException(
        'Solo quien organiza el evento puede publicarlo o pasarlo a borrador',
      );
    }
    const now = new Date();
    const phase = assertEditable(event, now);
    this.assertOwnFlyer(changes.imageUrl);
    assertCompleteLocation(changes);
    const startDate = changes.startDate
      ? new Date(changes.startDate)
      : event.startDate;
    if (phase === 'IN_PROGRESS') {
      assertInProgressChanges(event, changes);
    } else if (
      startDate.getTime() !== event.startDate.getTime() &&
      startDate <= now
    ) {
      throw new BadRequestException('La fecha de inicio tiene que ser futura');
    }
    const endDate = changes.endDate ? new Date(changes.endDate) : event.endDate;
    assertEndAfterStart(startDate, endDate);

    const backToDraft = changes.status === 'DRAFT' && event.status !== 'DRAFT';
    const hasTicketsTaken = event.ticketTypes.some(
      (ticketType) => ticketType.sold + ticketType.reserved > 0,
    );
    if (backToDraft && hasTicketsTaken) {
      throw new ConflictException(
        'Un evento con entradas vendidas o reservadas no puede volver a borrador',
      );
    }
    assertOwnBatchIds(event.ticketBatches, batches);
    // Without batches in the body, the stored ones still have to fit the event.
    assertBatchWindows(
      batches ?? event.ticketBatches,
      event.ticketBatches,
      endDate,
      now,
    );
    const activity = editActivity(
      { eventId: id, actorId: userId },
      eventUpdateSummary(infoChanges, newStatus),
      batchChanges,
    );
    if (batches) {
      await this.assertBatchChangesAllowed(event.ticketBatches, batches);
    }
    // A free ticket's entry deadline keeps its distance to the start: when the
    // event moves, so does the deadline. Null when neither date changes.
    const datesChange =
      startDate.getTime() !== event.startDate.getTime() ||
      endDate.getTime() !== event.endDate.getTime();
    const deadlineShiftMs = datesChange
      ? startDate.getTime() - event.startDate.getTime()
      : null;
    const updated = batches
      ? await this.eventsRepository.updateWithBatches(
          id,
          eventData,
          planBatchChanges(event.ticketBatches, batches),
          activity,
          deadlineShiftMs,
        )
      : await this.eventsRepository.update(
          id,
          eventData,
          activity,
          deadlineShiftMs,
        );

    // Publicar, editar uno publicado o pasarlo a borrador cambia su página.
    await this.searchIndexing.eventChanged(id, [event.status, updated.status]);
    if (holderChanges && updated.status === 'PUBLISHED') {
      await this.notifyTicketHolders(updated, userId, holderChanges);
    }
    return updated;
  }

  // The event leaves the public site and stays, read only, for its organizer,
  // its staff and its buyers, sales included. Only its owner deletes it; a
  // co-organizer can't, and to anyone else it doesn't exist. Buyers see the
  // contact the owner chose, or their account email.
  async remove(id: string, userId: string, contactEmail?: string) {
    const event = await this.eventsRepository.findForDeletion(id);
    if (event?.organizerId !== userId) {
      await this.eventAccess.assertOwner(id, userId);
    }
    if (!event) throw new NotFoundException('Evento no encontrado');
    await this.markDeleted(
      event,
      userId,
      contactEmail || event.organizer.email,
      false,
    );
  }

  // NeoPass takes an event down from its admin panel, which already checked
  // who asks. Buyers see the organizer's account email.
  async takeDown(id: string, adminId: string) {
    const event = await this.eventsRepository.findForDeletion(id);
    if (!event) throw new NotFoundException('Evento no encontrado');
    await this.markDeleted(event, adminId, event.organizer.email, true);
  }

  private async markDeleted(
    event: NonNullable<
      Awaited<ReturnType<EventsRepository['findForDeletion']>>
    >,
    actorId: string,
    contactEmail: string,
    byNeoPass: boolean,
  ) {
    const { id } = event;
    const deleted = await this.eventsRepository.markDeleted(id, {
      deletedAt: new Date(),
      deletedById: actorId,
      deletionContactEmail: contactEmail,
    });
    if (!deleted) throw new ConflictException('El evento ya fue eliminado');

    // Su página pasa a responder 404: que los buscadores la saquen.
    await this.searchIndexing.eventChanged(id, [event.status]);
    try {
      await this.notificationsService.notifyEventDeleted(
        event,
        actorId,
        byNeoPass,
      );
    } catch (error) {
      this.logger.error(
        `Could not notify the deletion of event ${id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // The change is already saved: a notice that cannot be saved is logged,
  // never retried, so it can't undo or repeat the edit.
  private async notifyTicketHolders(
    event: ChangedEvent & { id: string },
    actorId: string,
    changes: EventChanges,
  ) {
    try {
      await this.notificationsService.notifyEventChange(
        event,
        actorId,
        changes,
      );
    } catch (error) {
      this.logger.error(
        `Could not notify the change of event ${event.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // Each event carries what was collected for its tickets (paid orders).
  async findByOrganizer(userId: string) {
    const [events, revenueByEvent] = await Promise.all([
      this.eventsRepository.findByOrganizer(userId),
      this.eventsRepository.sumPaidRevenueByEvent(userId),
    ]);
    return events.map((event) => ({
      ...event,
      revenue: (
        revenueByEvent.get(event.id) ?? new Prisma.Decimal(0)
      ).toNumber(),
    }));
  }

  // Sales detail of one event for its organizer: totals and each batch and
  // ticket type.
  async getEventSales(eventId: string, userId: string) {
    const { event } = await this.findForTeam(eventId, userId, 'VIEW_SALES');
    const [revenueByTicketType, checkedIn, refundedOrders, feeAdjustment] =
      await Promise.all([
        this.eventsRepository.sumPaidRevenueByTicketType(eventId),
        this.eventsRepository.countCheckedInTickets(eventId),
        this.eventsRepository.countRefundedOrders(eventId),
        this.eventsRepository.sumPaidFeeAdjustment(eventId),
      ]);
    const { totals, batches } = buildEventSales(
      event,
      revenueByTicketType,
      new Date(),
    );
    return {
      event: {
        id: event.id,
        title: event.title,
        status: event.status,
        startDate: event.startDate,
        endDate: event.endDate,
        venueName: event.venueName,
        venueAddress: event.venueAddress,
      },
      totals: {
        ...totals,
        checkedIn,
        refundedOrders,
        feeAdjustment: feeAdjustment.toNumber(),
      },
      batches,
    };
  }

  async updateBatches(
    eventId: string,
    userId: string,
    batchesData: BatchDto[],
  ) {
    const { event: eventContext } = await this.findForTeam(
      eventId,
      userId,
      'MANAGE_BATCHES',
    );
    const now = new Date();
    if (assertEditable(eventContext, now) === 'IN_PROGRESS') {
      throw new ConflictException(BATCHES_LOCKED_MESSAGE);
    }
    assertOwnBatchIds(eventContext.ticketBatches, batchesData);
    assertBatchWindows(
      batchesData,
      eventContext.ticketBatches,
      eventContext.endDate,
      now,
    );
    await this.assertBatchChangesAllowed(
      eventContext.ticketBatches,
      batchesData,
    );

    const updated = await this.eventsRepository.updateBatchesTransaction(
      eventId,
      planBatchChanges(eventContext.ticketBatches, batchesData),
      editActivity(
        { eventId, actorId: userId },
        null,
        describeBatchChanges(eventContext.ticketBatches, batchesData),
      ),
    );
    // Las tandas cambian los precios y la disponibilidad de su página.
    await this.searchIndexing.eventChanged(eventId, [eventContext.status]);
    return updated;
  }

  // Ends or reopens the sale of one batch, or hides or shows it, right away.
  // Unlike the rest of the batch, this also works while the event is running.
  async changeBatchSale(
    eventId: string,
    userId: string,
    batchId: string,
    action: BatchSaleAction,
  ) {
    const { event } = await this.findForTeam(eventId, userId, 'MANAGE_BATCHES');
    const now = new Date();
    assertEditable(event, now);
    const batch = event.ticketBatches.find(({ id }) => id === batchId);
    if (!batch) throw new NotFoundException('Tanda no encontrada');

    const change = planBatchSaleAction(batch, action, now);
    if (!change) throw new ConflictException(ALREADY_APPLIED_MESSAGE[action]);
    const updated = await this.eventsRepository.updateBatchSale(
      eventId,
      batchId,
      change,
      {
        eventId,
        actorId: userId,
        type: 'BATCH_SALE_CHANGED',
        summary: BATCH_SALE_SUMMARY[action](batch.name),
      },
    );
    await this.searchIndexing.eventChanged(eventId, [event.status]);
    return updated;
  }

  // Takes one ticket type off sale for good, before or while the event runs:
  // buyers stop seeing it and can't buy it, while its tickets stay valid and
  // it can still go out as a free ticket. The time is the server's.
  async removeTicketTypeFromSale(
    eventId: string,
    userId: string,
    ticketTypeId: string,
  ) {
    const { event } = await this.findForTeam(eventId, userId, 'MANAGE_BATCHES');
    assertEditable(event, new Date());
    const ticketType = event.ticketTypes.find(({ id }) => id === ticketTypeId);
    if (!ticketType) throw new NotFoundException('Entrada no encontrada');
    if (!isOnSale(ticketType)) {
      throw new ConflictException(TICKET_TYPE_OFF_SALE_MESSAGE);
    }
    const batch = event.ticketBatches.find(
      ({ id }) => id === ticketType.batchId,
    );
    const updated = await this.eventsRepository.removeTicketTypeFromSale(
      eventId,
      ticketTypeId,
      {
        eventId,
        actorId: userId,
        type: 'BATCH_SALE_CHANGED',
        summary: batch
          ? `Quitó "${ticketType.name}" de la venta en "${batch.name}".`
          : `Quitó "${ticketType.name}" de la venta.`,
      },
    );
    if (!updated) throw new ConflictException(TICKET_TYPE_OFF_SALE_MESSAGE);
    await this.searchIndexing.eventChanged(eventId, [event.status]);
    return updated;
  }

  // Sold and reserved tickets keep their place in the stock, and a ticket type
  // with orders or tickets can't be deleted: they still point to it.
  private async assertBatchChangesAllowed(
    existing: ExistingBatchWithSales[],
    incoming: BatchDto[],
  ) {
    assertRemovedTypesUnchanged(existing, incoming);
    const incomingStock = new Map<string, number>();
    for (const batch of incoming) {
      for (const ticketType of batch.ticketTypes) {
        if (ticketType.id) incomingStock.set(ticketType.id, ticketType.stock);
      }
    }
    const existingTypes = existing.flatMap((batch) => batch.ticketTypes);

    for (const ticketType of existingTypes) {
      const taken = ticketType.sold + ticketType.reserved;
      const stock = incomingStock.get(ticketType.id);
      if (stock !== undefined && stock < taken) {
        throw new ConflictException(
          `El stock de "${ticketType.name}" no puede ser menor a sus ${taken} entradas vendidas o reservadas`,
        );
      }
    }

    const removedIds = existingTypes
      .filter((ticketType) => !incomingStock.has(ticketType.id))
      .map((ticketType) => ticketType.id);
    if (removedIds.length === 0) return;

    const inUse = await this.eventsRepository.findTicketTypesInUse(removedIds);
    if (inUse.length > 0) {
      const names = inUse.map((ticketType) => `"${ticketType.name}"`);
      throw new ConflictException(
        `No se pueden borrar entradas que ya tienen órdenes (${names.join(', ')}). Podés quitarlas de la venta o finalizar su tanda.`,
      );
    }
  }

  async getOrganizerStats(userId: string) {
    const events =
      await this.eventsRepository.getOrganizerEventsWithTickets(userId);

    const eventIds = events.map((e) => e.id);

    // PAID orders with items from these events, as far back as the chart goes
    const since = new Date();
    since.setDate(since.getDate() - CHART_DAYS);

    const paidOrders = await this.eventsRepository.getPaidOrdersForEvents(
      eventIds,
      since,
    );
    const totalRevenue =
      await this.eventsRepository.sumPaidTicketAmountForOrganizer(userId);

    // Tickets sold for ALL time, from ticketTypes.sold
    const totalSold = events
      .flatMap((event) => event.ticketTypes)
      .reduce((sum, ticketType) => sum + ticketType.sold, 0);

    const chartData = buildRevenueChart(paidOrders, eventIds, new Date());

    // Las últimas 50 ventas para el widget de "Últimas Ventas" y el Historial
    const recentTransactions = paidOrders.slice(0, 50).map((order) => ({
      id: order.id,
      name: order.user?.name || 'Usuario',
      event: order.orderItems[0]?.ticketType?.event?.title || 'Evento',
      amount: Number(order.ticketAmount),
      time: order.createdAt,
      status: order.status,
    }));

    return {
      totalEvents: events.length,
      totalTicketsSold: totalSold,
      totalRevenue: totalRevenue.toNumber(),
      activeEvents: events.filter(
        (e) => e.status === 'PUBLISHED' && e.deletedAt === null,
      ).length,
      chartData, // Revenue per day of the last CHART_DAYS days
      recentTransactions,
    };
  }

  // The organizer's staff by event, with what is owed to each promoter, to
  // each event and in total. Only the organizer's own events: upcoming ones
  // even without staff (they may need it) and closed ones that had staff.
  async getStaffOverview(organizerId: string) {
    const now = new Date();
    const [events, soldByPromoter, freeTicketsSent] = await Promise.all([
      this.eventsRepository.findStaffOverviewEvents(organizerId, now),
      this.eventsRepository.sumTicketsSoldByPromoter({ organizerId }),
      this.eventsRepository.countFreeTicketsSentByPromoter({ organizerId }),
    ]);
    return buildStaffOverview(events, soldByPromoter, now, freeTicketsSent);
  }

  // Where the person in session works as staff, from their own roles only.
  async getMyStaff(userId: string) {
    const [assignments, soldByPromoter, freeTicketsSent] = await Promise.all([
      this.eventsRepository.findMyStaffAssignments(userId),
      this.eventsRepository.sumTicketsSoldByPromoter({ userId }),
      this.eventsRepository.countFreeTicketsSentByPromoter({ userId }),
    ]);
    return buildMyStaff(
      assignments,
      soldByPromoter,
      new Date(),
      freeTicketsSent,
    );
  }

  async addStaff(
    eventId: string,
    userId: string,
    {
      userId: inviteeId,
      role,
      commissionType,
      commissionValue,
      permissions,
      freeTicketLimit,
      freeTicketTypes: chosenTypes,
    }: AddStaffDto,
  ) {
    const { access, event } = await this.findForTeam(
      eventId,
      userId,
      'MANAGE_STAFF',
    );
    if (role === 'MANAGER' && access.role !== 'OWNER') {
      throw new ForbiddenException(
        'Solo quien organiza el evento puede invitar co-organizadores',
      );
    }
    // Only the owner: a co-organizer with a limit could skip it by inviting a
    // promoter with more.
    const promoterLimit =
      role === 'PROMOTER' ? (freeTicketLimit ?? null) : null;
    if (promoterLimit !== null && access.role !== 'OWNER') {
      throw new ForbiddenException(
        'Solo quien organiza el evento puede habilitar QR free a un RRPP',
      );
    }
    // Nobody can work an event that is over: a promoter couldn't sell anymore.
    if (getEventPhase(event, new Date()) === 'CLOSED') {
      throw new ConflictException(
        event.status === 'CANCELLED'
          ? 'El evento está cancelado: no se puede sumar staff'
          : 'El evento ya terminó: no se puede sumar staff',
      );
    }

    // Only promoters earn a commission and only co-organizers have
    // permissions: for the other roles they are ignored.
    const commissionTerms =
      role === 'PROMOTER' ? { commissionType, commissionValue } : {};
    if (
      role === 'PROMOTER' &&
      commissionType === 'PERCENTAGE' &&
      (commissionValue ?? 0) > 100
    ) {
      throw new BadRequestException(
        'El porcentaje de comisión tiene que estar entre 0 y 100',
      );
    }
    const permissionsProblem =
      role === 'MANAGER' && permissionsError(permissions ?? []);
    if (permissionsProblem) throw new BadRequestException(permissionsProblem);
    const sendsFreeTickets =
      role === 'MANAGER'
        ? (permissions ?? []).includes('SEND_FREE_TICKETS')
        : promoterLimit !== null;
    const freeTicketTypes = sendsFreeTickets
      ? pickFreeTicketTypes(
          chosenTypes,
          await this.eventsRepository.findTicketTypeNames(eventId),
        )
      : [];
    const coOrganizer =
      role === 'MANAGER'
        ? coOrganizerTerms(permissions ?? [], freeTicketLimit, freeTicketTypes)
        : null;

    const user = await this.userRepository.findById(inviteeId);
    if (!user) {
      throw new NotFoundException(
        'Usuario no registrado. Pedile que se registre en NeoPass primero.',
      );
    }

    // One invitation per role: someone who rejected it can be invited again.
    const existing = await this.eventsRepository.findEventStaff(
      eventId,
      user.id,
      role,
    );
    if (existing?.status === 'PENDING') {
      throw new ConflictException(
        `El usuario ya tiene una invitación pendiente como ${STAFF_ROLE_LABEL[role]} en este evento.`,
      );
    }
    if (existing?.status === 'ACCEPTED') {
      throw new ConflictException(
        `El usuario ya es ${STAFF_ROLE_LABEL[role]} de este evento.`,
      );
    }

    let terms = '';
    if (role === 'PROMOTER' && commissionType && commissionValue) {
      terms =
        commissionType === 'PERCENTAGE'
          ? `, con ${commissionValue}% de comisión por entrada`
          : `, con $${commissionValue} de comisión por entrada`;
    }
    if (promoterLimit !== null) {
      terms += `${terms ? ' y' : ', con'} ${freeTicketsUpTo(promoterLimit, freeTicketTypes)}`;
    }
    // A promoter invited again starts from these terms, not the rejected ones.
    const freeTicketTerms =
      role === 'PROMOTER'
        ? promoterFreeTicketTerms(promoterLimit, freeTicketTypes)
        : {};
    const willDo =
      coOrganizer &&
      describePermissions(
        coOrganizer.permissions,
        coOrganizer.freeTicketLimit,
        coOrganizer.freeTicketTypes,
      );

    const staff = await this.eventsRepository.saveStaffInvitation(
      existing?.id ?? null,
      {
        eventId,
        userId: user.id,
        role,
        ...commissionTerms,
        ...coOrganizer,
        ...freeTicketTerms,
      },
      coOrganizer
        ? {
            eventId,
            actorId: userId,
            type: 'CO_ORGANIZER_INVITED',
            summary: `Invitó a ${user.name} a co-organizar. Va a poder ${willDo}.`,
          }
        : {
            eventId,
            actorId: userId,
            type: 'STAFF_INVITED',
            summary: `Invitó a ${user.name} como ${INVITED_ROLE_LABEL[role]}${terms}.`,
          },
    );

    const again = existing ? ' de nuevo' : '';
    await this.notificationsService.create({
      userId: user.id,
      type: 'STAFF_INVITE',
      title: 'Nueva invitación',
      message: coOrganizer
        ? `Te invitaron${again} como co-organizador al evento "${event.title}". Vas a poder ${willDo}.`
        : `Te invitaron${again} como ${INVITED_ROLE_LABEL[role]} al evento "${event.title}"${terms}.`,
      eventId: event.id,
      actionUrl: '/panel/staff',
      metadata: {
        eventStaffId: staff.id,
        role,
        ...commissionTerms,
        ...coOrganizer,
        ...freeTicketTerms,
        status: 'PENDING',
      },
    });

    return staff;
  }

  // Holders of the event's tickets: the name of whoever holds each one now.
  async getEventAttendees(
    eventId: string,
    userId: string,
    { q, page, limit }: ListAttendeesQueryDto,
  ) {
    await this.eventAccess.assertCan(eventId, userId, 'VIEW_ATTENDEES');
    const { items, total } = await this.eventsRepository.findEventAttendees(
      eventId,
      { search: q?.trim() || undefined, skip: (page - 1) * limit, take: limit },
    );
    return {
      items: items.map(({ id, ...ticket }) => ({
        ticketId: id,
        ...toAttendee(ticket),
      })),
      total,
      page,
      limit,
    };
  }

  async exportEventAttendees(eventId: string, userId: string) {
    await this.eventAccess.assertCan(eventId, userId, 'VIEW_ATTENDEES');
    const tickets = await this.eventsRepository.findAllEventAttendees(eventId);
    // Recorded before handing it out: no list leaves without a trace.
    await this.eventsRepository.recordActivity({
      eventId,
      actorId: userId,
      type: 'ATTENDEES_EXPORTED',
      summary: exportActivitySummary(tickets.length),
    });
    return attendeesCsv(tickets.map(toAttendee));
  }

  // Every co-organizer scans, so they all see who got in.
  async getEventCheckIns(eventId: string, userId: string) {
    await this.eventAccess.getAccess(eventId, userId);
    const [ticketTypes, counts] = await Promise.all([
      this.eventsRepository.findEventTicketTypes(eventId),
      this.eventsRepository.countTicketsByTypeAndStatus(eventId),
    ]);
    return summarizeCheckIns(ticketTypes, counts);
  }

  // Promoters of the event with what they sold, earned and were paid. The
  // payments happen outside NeoPass: the organizer records them here.
  async getEventPromoters(eventId: string, userId: string) {
    await this.eventAccess.assertCan(eventId, userId, 'MANAGE_STAFF');
    const promoters = await this.eventsRepository.findEventPromoters(eventId);
    return promoters.map(
      ({ user, orders, payments, totalEarned, totalPaid, ...promoter }) => ({
        id: promoter.id,
        status: promoter.status,
        name: user.name,
        email: user.email,
        commissionType: promoter.commissionType,
        commissionValue: promoter.commissionValue?.toNumber() ?? null,
        ticketsSold: orders
          .flatMap((order) => order.orderItems)
          .reduce((sum, item) => sum + item.quantity, 0),
        salesAmount: Prisma.Decimal.sum(
          0,
          ...orders.map((order) => order.ticketAmount),
        ).toNumber(),
        totalEarned: totalEarned.toNumber(),
        totalPaid: totalPaid.toNumber(),
        balance: totalEarned.minus(totalPaid).toNumber(),
        payments: payments.map(toPaymentRecord),
      }),
    );
  }

  // Only the owner gives, changes or takes away a promoter's free tickets.
  // Lowering the limit under what they already sent, or taking a type away,
  // cancels nothing: it stops the next ones.
  async updatePromoterFreeTickets(
    eventId: string,
    userId: string,
    staffId: string,
    {
      freeTicketLimit,
      freeTicketTypes: chosenTypes,
    }: UpdatePromoterFreeTicketsDto,
  ) {
    const { access, event } = await this.findForTeam(
      eventId,
      userId,
      'MANAGE_STAFF',
    );
    if (access.role !== 'OWNER') {
      throw new ForbiddenException(
        'Solo quien organiza el evento puede habilitar QR free a un RRPP',
      );
    }
    if (getEventPhase(event, new Date()) === 'CLOSED') {
      throw new ConflictException(
        'El evento ya terminó: no se pueden cambiar los QR free',
      );
    }
    const staff = await this.eventsRepository.findEventStaffById(staffId);
    if (!staff || staff.event.id !== eventId || staff.role !== 'PROMOTER') {
      throw new NotFoundException('RRPP no encontrado');
    }
    if (staff.status === 'REJECTED') {
      throw new ConflictException(
        'Rechazó la invitación: invitalo de nuevo para darle QR free',
      );
    }

    const freeTicketTypes =
      freeTicketLimit === null
        ? []
        : pickFreeTicketTypes(
            chosenTypes,
            await this.eventsRepository.findTicketTypeNames(eventId),
          );
    const updated = await this.eventsRepository.updateStaffTerms(
      staffId,
      promoterFreeTicketTerms(freeTicketLimit, freeTicketTypes),
    );
    if (staff.status === 'ACCEPTED') {
      await this.notificationsService.create({
        userId: staff.userId,
        type: 'SYSTEM',
        title: 'QR free',
        message: promoterFreeTicketsNotice(
          event.title,
          freeTicketLimit,
          freeTicketTypes,
        ),
        eventId,
        actionUrl: `/panel/rpp/${eventId}`,
      });
    }
    return {
      id: updated.id,
      freeTicketLimit: updated.freeTicketLimit,
      freeTicketTypes: updated.freeTicketTypes,
    };
  }

  async registerPromoterPayment(
    eventId: string,
    userId: string,
    staffId: string,
    { amount, note }: RegisterPromoterPaymentDto,
  ) {
    await this.eventAccess.assertCan(eventId, userId, 'MANAGE_STAFF');
    const promoter = await this.eventsRepository.findEventPromoterTotals(
      eventId,
      staffId,
    );
    if (!promoter) throw new NotFoundException('RRPP no encontrado');

    const recorded = await this.eventsRepository.registerPromoterPayment(
      {
        eventStaffId: staffId,
        amount: new Prisma.Decimal(amount),
        note: note ?? null,
        registeredById: userId,
      },
      {
        eventId,
        actorId: userId,
        type: 'PROMOTER_PAYMENT_REGISTERED',
        summary: `Registró un pago de ${formatPesos(amount)} a ${promoter.user.name}.`,
      },
    );
    if (!recorded) {
      // Read again: another payment may have just taken the balance.
      const current = await this.eventsRepository.findEventPromoterTotals(
        eventId,
        staffId,
      );
      const balance = current
        ? current.totalEarned.minus(current.totalPaid).toNumber()
        : 0;
      throw new ConflictException(
        `El pago supera lo que se le debe (${formatPesos(Math.max(0, balance))})`,
      );
    }
    return {
      ...toPaymentRecord(recorded.payment),
      totalPaid: recorded.totalPaid.toNumber(),
      balance: recorded.totalEarned.minus(recorded.totalPaid).toNumber(),
    };
  }

  async getEventStaff(eventId: string, userId: string) {
    await this.eventAccess.assertCan(eventId, userId, 'MANAGE_STAFF');
    return this.eventsRepository.getEventStaffByEvent(eventId);
  }

  async getPromoterEventStats(userId: string, eventId: string) {
    const staff = await this.eventsRepository.getPromoterStatsForEvent(
      userId,
      eventId,
    );
    if (!staff) {
      throw new NotFoundException('No sos RRPP de este evento');
    }

    const recentSales = staff.orders.map((order) => {
      const ticketsCount = order.orderItems.reduce(
        (acc, item) => acc + item.quantity,
        0,
      );

      return {
        id: order.id,
        buyer: order.user.name,
        tickets: ticketsCount,
        price: Number(order.ticketAmount),
        // Fixed when the order was paid, not recalculated with today's rate.
        commission: Number(order.promoterCommission ?? 0),
        date: order.createdAt,
      };
    });

    const totalTicketsSold = recentSales.reduce(
      (acc, sale) => acc + sale.tickets,
      0,
    );

    // What they need to send their free tickets, only if the owner let them
    // as a promoter (a co-organizer sends them from the event detail): the
    // batches bring only the types they can send.
    const access = await this.eventAccess.getFreeTicketsAccess(eventId, userId);
    const { status, startDate, endDate, deletedAt } = staff.event;
    const freeTickets =
      access?.role === 'PROMOTER' && access.quota
        ? {
            limit: access.quota.limit,
            event: { status, startDate, endDate, deletedAt },
            ticketBatches: allowedFreeTicketBatches(
              await this.eventsRepository.findFreeTicketBatches(eventId),
              access.types ?? [],
            ),
          }
        : null;

    return {
      staffId: staff.id,
      eventName: staff.event.title,
      totalEarned: Number(staff.totalEarned),
      totalPaid: staff.totalPaid.toNumber(),
      balance: staff.totalEarned.minus(staff.totalPaid).toNumber(),
      payments: staff.payments.map(toPaymentRecord),
      totalTicketsSold,
      clicks: staff.clicks,
      recentSales,
      freeTickets,
    };
  }

  async getPublicPromoters(eventId: string) {
    if (!(await this.eventsRepository.isPublicEvent(eventId, new Date()))) {
      throw new NotFoundException('Evento no encontrado');
    }
    const staff = await this.eventsRepository.getEventStaffByEvent(eventId);
    // Return only PROMOTERs with their ID and Name for public use
    return staff
      .filter((s) => s.role === 'PROMOTER' && s.status === 'ACCEPTED')
      .map((s) => ({
        id: s.id,
        name: s.user.name,
      }));
  }

  async acceptInvitation(eventStaffId: string, userId: string) {
    await this.respondToInvitation(eventStaffId, userId, 'ACCEPTED');
    return { success: true, message: 'Invitación aceptada correctamente' };
  }

  async rejectInvitation(eventStaffId: string, userId: string) {
    await this.respondToInvitation(eventStaffId, userId, 'REJECTED');
    return { success: true, message: 'Invitación rechazada correctamente' };
  }

  // Only the invitee answers, and only once: the answer is a conditional update
  // on PENDING, so two answers at the same time can't both go through.
  private async respondToInvitation(
    eventStaffId: string,
    userId: string,
    status: InvitationAnswer,
  ) {
    const staff = await this.eventsRepository.findEventStaffById(eventStaffId);
    if (!staff || staff.userId !== userId) {
      throw new NotFoundException('Invitación no encontrada');
    }
    const answered = await this.eventsRepository.answerPendingInvitation(
      eventStaffId,
      status,
    );
    if (!answered) {
      throw new ConflictException('Esta invitación ya fue procesada.');
    }

    await this.notificationsService.updateStaffInviteStatus(
      userId,
      eventStaffId,
      status,
    );
    const accepted = status === 'ACCEPTED';
    await this.notificationsService.create({
      userId: staff.event.organizerId,
      type: 'SYSTEM',
      title: accepted ? 'Invitación aceptada' : 'Invitación rechazada',
      message: `${staff.user.name} ${accepted ? 'aceptó' : 'rechazó'} tu invitación para ser ${STAFF_ROLE_LABEL[staff.role]} en "${staff.event.title}".`,
      eventId: staff.event.id,
    });
  }
}
