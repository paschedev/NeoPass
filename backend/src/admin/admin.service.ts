import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { organizerDisplayName } from '../common/organizer-name';
import { getEventPhase } from '../events/event-phase';
import { EventsService } from '../events/events.service';
import { MailService } from '../mail/mail.service';
import { ticketCode } from '../mail/tickets-pdf';
import { NotificationsService } from '../notifications/notifications.service';
import { hasUsableMercadoPagoToken } from '../payments/mercadopago-token';
import { SearchIndexingService } from '../search-indexing/search-indexing.service';
import { eventForMail } from '../tickets/event-for-mail';
import { AdminRepository } from './repositories/admin.repository';

const EVENTS_PAGE_SIZE = 20;
const TICKETS_PAGE_SIZE = 20;
const USERS_PAGE_SIZE = 20;
const ZERO = new Prisma.Decimal(0);

type AdminTicketRow = Awaited<
  ReturnType<AdminRepository['findTickets']>
>['items'][number];

type AdminUserRow = Awaited<
  ReturnType<AdminRepository['findUsers']>
>['items'][number];

type TicketForAction = NonNullable<
  Awaited<ReturnType<AdminRepository['findTicketForAction']>>
>;

const EVENT_CLOSED_MESSAGE =
  'El evento terminó, se canceló o se dio de baja: la entrada ya no sirve.';

// A ticket as support reads it: who has it, who bought it if that was someone
// else, where it came from (a purchase or a free ticket) and, if NeoPass
// annulled it, when and why.
function toAdminTicket({
  userId,
  user,
  ticketType: { batch, event, name },
  order,
  freeTicketGrant: grant,
  cancelledAt,
  cancellationReason,
  ...ticket
}: AdminTicketRow) {
  return {
    ...ticket,
    code: ticketCode(ticket.id),
    event,
    ticketType: { name, batchName: batch?.name ?? null },
    owner:
      user ??
      (grant && { name: grant.recipientName, email: grant.recipientEmail }),
    ownerHasAccount: userId !== null,
    buyer: order && order.userId !== userId ? order.user : null,
    origin: order
      ? {
          type: 'PURCHASE' as const,
          purchasedAt: order.createdAt,
          total: order.totalAmount.toNumber(),
          promoterName: order.promoter?.user.name ?? null,
        }
      : grant && {
          type: 'FREE' as const,
          sentBy: grant.issuedBy.name,
          validUntil: grant.validUntil,
          cancelledByOrganizer: grant.cancelledAt !== null,
        },
    cancelledByNeoPass: cancelledAt
      ? { at: cancelledAt, reason: cancellationReason }
      : null,
  };
}

// An account as support reads it: how it enters and what it has, never the
// secrets themselves.
function toAdminUser(
  {
    passwordHash,
    googleId,
    mercadoPagoAccessToken,
    mercadoPagoTokenExpiresAt,
    emailVerifiedAt,
    organizerProfile,
    suspendedAt,
    suspensionReason,
    _count,
    ...user
  }: AdminUserRow,
  now: Date,
) {
  return {
    ...user,
    emailVerified: emailVerifiedAt !== null,
    hasPassword: passwordHash !== null,
    hasGoogle: googleId !== null,
    hasLinkedMp: hasUsableMercadoPagoToken(
      { mercadoPagoAccessToken, mercadoPagoTokenExpiresAt },
      now,
    ),
    companyName: organizerProfile?.companyName ?? null,
    phone: organizerProfile?.phone ?? null,
    eventCount: _count.organizedEvents,
    ticketCount: _count.tickets,
    suspension: suspendedAt
      ? { at: suspendedAt, reason: suspensionReason }
      : null,
  };
}

function ticketNotice(ticket: TicketForAction) {
  return {
    code: ticketCode(ticket.id),
    ownerId: ticket.userId,
    typeName: ticket.ticketType.name,
    purchased: ticket.orderId !== null,
    event: ticket.ticketType.event,
  };
}

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly adminRepository: AdminRepository,
    private readonly notificationsService: NotificationsService,
    private readonly mailService: MailService,
    private readonly searchIndexing: SearchIndexingService,
    private readonly eventsService: EventsService,
  ) {}

  async listEvents(q: string | undefined, page: number) {
    const { items, total } = await this.adminRepository.findEvents({
      search: q?.trim() || undefined,
      skip: (page - 1) * EVENTS_PAGE_SIZE,
      take: EVENTS_PAGE_SIZE,
    });
    const { tickets, money } = await this.adminRepository.sumSalesByEvent(
      items.map((item) => item.id),
    );
    return {
      items: items.map(({ deletedById, organizerId, ...event }) => ({
        ...event,
        // Whoever isn't its organizer deleted it on behalf of NeoPass.
        deletedByNeoPass: event.deletedAt ? deletedById !== organizerId : null,
        sales: {
          sold: tickets.get(event.id)?.sold ?? 0,
          capacity: tickets.get(event.id)?.capacity ?? 0,
          revenue: (money.get(event.id)?.revenue ?? ZERO).toNumber(),
          marketplaceFee: (
            money.get(event.id)?.marketplaceFee ?? ZERO
          ).toNumber(),
        },
      })),
      total,
      page,
      limit: EVENTS_PAGE_SIZE,
    };
  }

  async listTickets(q: string | undefined, page: number) {
    const { items, total } = await this.adminRepository.findTickets({
      search: q?.trim() || undefined,
      skip: (page - 1) * TICKETS_PAGE_SIZE,
      take: TICKETS_PAGE_SIZE,
    });
    return {
      items: items.map(toAdminTicket),
      total,
      page,
      limit: TICKETS_PAGE_SIZE,
    };
  }

  // The same ticket to whoever has it: the account that owns a bought one,
  // or the email a free one was sent to (it has no account and can't be
  // transferred). Never anyone else: that would be giving it away. With
  // `newQr` it first gets a new QR, for when the old one leaked: the old one
  // stops letting anyone in and the owner hears why.
  async resendTicket(ticketId: string, adminId: string, newQr = false) {
    const ticket = await this.adminRepository.findTicketForResend(ticketId);
    if (!ticket) throw new NotFoundException('Entrada no encontrada');
    if (ticket.status !== 'VALID') {
      throw new ConflictException('Solo se reenvían las entradas válidas.');
    }
    const { event } = ticket.ticketType;
    if (getEventPhase(event, new Date()) === 'CLOSED') {
      throw new ConflictException(EVENT_CLOSED_MESSAGE);
    }
    const grant = ticket.freeTicketGrant;
    const recipient = grant
      ? { email: grant.recipientEmail, name: grant.recipientName }
      : ticket.user;
    if (!recipient) {
      throw new ConflictException('La entrada no tiene a quién mandarla.');
    }

    let { qrCode } = ticket;
    if (newQr) {
      qrCode = randomUUID();
      if (!(await this.adminRepository.changeQrCode(ticket.id, qrCode))) {
        throw new ConflictException(
          'La entrada cambió mientras la tocabas. Recargá y probá de nuevo.',
        );
      }
      this.logger.log(`Admin ${adminId} changed the QR of ticket ${ticket.id}`);
    }

    const tickets = [
      {
        id: ticket.id,
        qrCode,
        ticketTypeName: ticket.ticketType.name,
        ...eventForMail(event),
      },
    ];
    if (grant) {
      await this.mailService.queueFreeTicketsEmail(
        {
          to: recipient.email,
          name: recipient.name,
          organizerName: organizerDisplayName(event.organizer),
          eventId: event.id,
          validUntil: grant.validUntil?.toISOString() ?? null,
          tickets,
        },
        `admin-resend-${ticket.id}-${Date.now()}`,
      );
    } else if (ticket.user) {
      await this.mailService.queueTicketsEmail({
        to: ticket.user.email,
        name: ticket.user.name,
        tickets,
      });
    }
    this.logger.log(`Admin ${adminId} resent ticket ${ticket.id}`);
    const { userId } = ticket;
    if (newQr && userId) {
      await this.safely(`the new QR of ticket ${ticket.id}`, () =>
        this.notificationsService.notifyTicketQrChanged(userId, event),
      );
    }
    return { sentTo: recipient.email };
  }

  // The QR stops working at the door. It moves no money and frees no place:
  // if the purchase is refunded later, that undoes it once, as usual.
  async cancelTicket(
    ticketId: string,
    { reason, password }: { reason: string; password: string },
    adminId: string,
  ) {
    await this.assertPassword(adminId, password);
    const ticket = await this.findOpenTicket(ticketId);
    if (ticket.status !== 'VALID') {
      throw new ConflictException('Solo se anulan las entradas válidas.');
    }
    const cancelled = await this.adminRepository.cancelTicket(ticketId, {
      adminId,
      reason,
      now: new Date(),
    });
    if (!cancelled) {
      throw new ConflictException(
        'La entrada cambió mientras la anulabas. Recargá y probá de nuevo.',
      );
    }
    this.logger.log(`Admin ${adminId} cancelled ticket ${ticketId}`);
    await this.safely(`the cancellation of ticket ${ticketId}`, () =>
      this.notificationsService.notifyTicketCancellation(
        ticketNotice(ticket),
        'CANCELLED',
      ),
    );
    return { id: ticketId, status: 'CANCELLED' as const };
  }

  // Undoes an annulment of NeoPass's, with the same QR. Never one of a
  // refund or of the organizer.
  async reactivateTicket(ticketId: string, adminId: string) {
    const ticket = await this.findOpenTicket(ticketId);
    if (!(await this.adminRepository.reactivateTicket(ticketId))) {
      throw new ConflictException(
        'Solo se reactivan las entradas que anuló NeoPass y que nadie más anuló ni devolvió.',
      );
    }
    this.logger.log(`Admin ${adminId} reactivated ticket ${ticketId}`);
    await this.safely(`the reactivation of ticket ${ticketId}`, () =>
      this.notificationsService.notifyTicketCancellation(
        ticketNotice(ticket),
        'REACTIVATED',
      ),
    );
    return { id: ticketId, status: 'VALID' as const };
  }

  async listUsers(q: string | undefined, page: number) {
    const { items, total } = await this.adminRepository.findUsers({
      search: q?.trim() || undefined,
      skip: (page - 1) * USERS_PAGE_SIZE,
      take: USERS_PAGE_SIZE,
    });
    const now = new Date();
    return {
      items: items.map((user) => toAdminUser(user, now)),
      total,
      page,
      limit: USERS_PAGE_SIZE,
    };
  }

  // The account can't sign in and its open sessions stop working
  // (JwtStrategy). Its tickets still get in and its events stay as they are.
  async suspendUser(
    userId: string,
    { reason, password }: { reason: string; password: string },
    adminId: string,
  ) {
    await this.assertPassword(adminId, password);
    const user = await this.adminRepository.findUserRole(userId);
    if (!user) throw new NotFoundException('Cuenta no encontrada');
    if (user.role === 'ADMIN') {
      throw new ConflictException('Una cuenta ADMIN no se puede suspender.');
    }
    const now = new Date();
    const suspended = await this.adminRepository.suspendUser(userId, {
      adminId,
      reason,
      now,
    });
    if (!suspended)
      throw new ConflictException('La cuenta ya está suspendida.');
    this.logger.log(`Admin ${adminId} suspended user ${userId}`);
    return { id: userId, suspendedAt: now };
  }

  async reactivateUser(userId: string, adminId: string) {
    const user = await this.adminRepository.findUserRole(userId);
    if (!user) throw new NotFoundException('Cuenta no encontrada');
    if (!(await this.adminRepository.reactivateUser(userId))) {
      throw new ConflictException('La cuenta no está suspendida.');
    }
    this.logger.log(`Admin ${adminId} reactivated user ${userId}`);
    return { id: userId, suspendedAt: null };
  }

  async takeDownEvent(eventId: string, password: string, adminId: string) {
    await this.assertPassword(adminId, password);
    await this.eventsService.takeDown(eventId, adminId);
    this.logger.log(`Admin ${adminId} took down event ${eventId}`);
    return { id: eventId };
  }

  // 403 and not 401: a wrong password must not close the admin's session.
  private async assertPassword(adminId: string, password: string) {
    const hash = await this.adminRepository.findPasswordHash(adminId);
    if (!hash) {
      throw new ForbiddenException(
        'Tu cuenta no tiene contraseña. Creala en Configuración para confirmar esta acción.',
      );
    }
    if (!(await bcrypt.compare(password, hash))) {
      throw new ForbiddenException('Contraseña incorrecta.');
    }
  }

  // A ticket whose event can still be attended.
  private async findOpenTicket(ticketId: string) {
    const ticket = await this.adminRepository.findTicketForAction(ticketId);
    if (!ticket) throw new NotFoundException('Entrada no encontrada');
    if (getEventPhase(ticket.ticketType.event, new Date()) === 'CLOSED') {
      throw new ConflictException(EVENT_CLOSED_MESSAGE);
    }
    return ticket;
  }

  // The change is already saved: a notice that can't be saved is logged,
  // never retried, so it can't undo or repeat it.
  private async safely(what: string, notify: () => Promise<unknown>) {
    try {
      await notify();
    } catch (error) {
      this.logger.error(
        `Could not notify ${what}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // Applies from the next purchase on: a started order keeps the fee it was
  // priced with, and that is what Mercado Pago charges.
  async updateServiceFee(eventId: string, percentage: number, adminId: string) {
    const event = await this.adminRepository.findEventPhase(eventId);
    if (!event) throw new NotFoundException('Evento no encontrado');
    if (getEventPhase(event, new Date()) === 'CLOSED') {
      throw new ConflictException(
        'El evento ya no vende entradas: su cargo no se puede cambiar.',
      );
    }
    const updated = await this.adminRepository.updateServiceFee(
      eventId,
      percentage,
    );
    this.logger.log(
      `Admin ${adminId} set the service fee of event ${eventId} to ${percentage}%`,
    );
    return updated;
  }

  // The event comes back as it was before its deletion: if it hasn't ended
  // it sells again, and its valid tickets get in again. Their holders were
  // told their tickets no longer worked, so they hear about it, and so does
  // the organizer.
  async restoreEvent(eventId: string, adminId: string) {
    const event = await this.adminRepository.findEventForRestore(eventId);
    if (!event) throw new NotFoundException('Evento no encontrado');
    if (!(await this.adminRepository.restoreEvent(eventId))) {
      throw new ConflictException('El evento no está eliminado.');
    }
    this.logger.log(`Admin ${adminId} restored event ${eventId}`);
    // Si estaba publicado, su página vuelve a existir.
    await this.searchIndexing.eventChanged(eventId, [event.status]);

    const ticketsWorkAgain =
      getEventPhase({ ...event, deletedAt: null }, new Date()) !== 'CLOSED';
    try {
      await this.notificationsService.notifyEventRestored(
        event,
        adminId,
        ticketsWorkAgain,
      );
    } catch (error) {
      this.logger.error(
        `Could not notify the restore of event ${eventId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
    return { id: eventId, deletedAt: null };
  }
}
