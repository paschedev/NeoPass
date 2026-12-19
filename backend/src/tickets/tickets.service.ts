import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { TicketsRepository } from './repositories/tickets.repository';
import { NotificationsService } from '../notifications/notifications.service';
import { MailService } from '../mail/mail.service';
import { isUniqueViolation } from '../prisma/prisma-errors';
import { getEventPhase } from '../events/event-phase';
import { checkInOpensAt } from './check-in-window';
import { Prisma } from '@prisma/client';
import { eventForMail } from './event-for-mail';
import { withdrawalForBuyer } from './withdrawal-window';
import {
  organizerDisplayName,
  type OrganizerForName,
} from '../common/organizer-name';

interface DoorCheckIn {
  checkedAt: Date;
  scannerId: string;
  scanner: { name: string };
}

// Saying when and by whom tells the door its own re-scan apart from a
// shared screenshot. Only the event's staff gets this far.
function usedResult(checkIn: DoorCheckIn | null, scannerId: string) {
  return {
    success: false,
    status: 'USED',
    message: 'YA INGRESÓ',
    ...(checkIn && {
      usedAt: checkIn.checkedAt.toISOString(),
      usedBy: checkIn.scanner.name,
      usedByYou: checkIn.scannerId === scannerId,
    }),
  };
}

type EventForBuyer = {
  deletedAt: Date | null;
  deletedById: string | null;
  deletionContactEmail: string | null;
  organizerId: string;
  organizer: OrganizerForName;
};

// A deleted event tells its buyers who deleted it (the organizer, or NeoPass
// taking it down) and how to reach the organizer. The contact only leaves the
// database for deleted events.
function withDeletionNotice<T extends EventForBuyer>({
  deletedAt,
  deletedById,
  deletionContactEmail,
  organizerId,
  organizer,
  ...event
}: T) {
  return {
    ...event,
    deletion: deletedAt
      ? {
          byNeoPass: deletedById !== organizerId,
          organizerName: organizerDisplayName(organizer),
          contactEmail: deletionContactEmail,
        }
      : null,
  };
}

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    private readonly ticketsRepository: TicketsRepository,
    private readonly mailService: MailService,
    private readonly notificationsService: NotificationsService,
  ) {}

  // Runs inside the payment transaction: the tickets exist only if it commits.
  async generateTicketsForOrder(orderId: string, tx: Prisma.TransactionClient) {
    const order = await this.ticketsRepository.findOrderWithItems(orderId, tx);

    const ticketData: Prisma.TicketCreateManyInput[] = [];
    for (const item of order.orderItems) {
      for (let i = 0; i < item.quantity; i++) {
        ticketData.push({
          orderId: order.id,
          ticketTypeId: item.ticketTypeId,
          userId: order.userId,
          // Prisma will generate uuid for qrCode and id automatically
        });
      }
    }

    await this.ticketsRepository.createTickets(ticketData, tx);
    this.logger.log(
      `Generated ${ticketData.length} tickets for Order ${order.id}`,
    );
  }

  // Called after the payment commits, never inside its transaction: a payment
  // that rolls back must not send tickets. One mail per order (jobId), and
  // none once the order was cancelled (a refund or a withdrawal voided them).
  async queueOrderTicketsEmail(orderId: string) {
    const order = await this.ticketsRepository.findOrderTicketsForMail(orderId);
    if (!order || order.status !== 'PAID' || order.tickets.length === 0) {
      return;
    }

    await this.mailService.queueTicketsEmail(
      {
        to: order.user.email,
        name: order.user.name,
        tickets: order.tickets.map((ticket) => ({
          id: ticket.id,
          qrCode: ticket.qrCode,
          ticketTypeName: ticket.ticketType.name,
          ...eventForMail(ticket.ticketType.event),
        })),
        purchase: true,
      },
      `tickets-${orderId}`,
    );
  }

  // The account's tickets and, once its email is confirmed, the free tickets
  // sent to that mailbox: they appear because the emails match, they are not
  // moved to the account (they can't be transferred).
  async findMyTickets(userId: string) {
    const account = await this.ticketsRepository.findAccountEmail(userId);
    const tickets = await this.ticketsRepository.findMyTickets(
      userId,
      account?.emailVerifiedAt ? account.emailKey : null,
    );
    const now = new Date();
    return tickets.map(
      ({
        ticketType: { event, ...ticketType },
        freeTicketGrant,
        order,
        ...ticket
      }) => ({
        ...ticket,
        freeTicket: freeTicketGrant && {
          validUntil: freeTicketGrant.validUntil,
        },
        ...withdrawalForBuyer(order, event, userId, now),
        ticketType: { ...ticketType, event: withDeletionNotice(event) },
      }),
    );
  }

  // While the email is not confirmed anyone could have opened the account
  // with someone else's email: of the free tickets sent there it only learns
  // how many still let someone in, nothing about them.
  async countLockedFreeTickets(userId: string) {
    const account = await this.ticketsRepository.findAccountEmail(userId);
    if (!account || account.emailVerifiedAt) return { count: 0 };
    return {
      count: await this.ticketsRepository.countUsableFreeTickets(
        account.emailKey,
        new Date(),
      ),
    };
  }

  async processCheckIn(
    qrCode: string,
    scannerId: string,
    userAgent: string | undefined,
  ) {
    const ticket = await this.ticketsRepository.findTicketForValidation(qrCode);

    if (!ticket) {
      return { success: false, status: 'INVALID', message: 'INVÁLIDO' };
    }

    // The organizer of the event, or an accepted scanner or manager of it.
    const event = ticket.ticketType.event;
    if (event.organizerId !== scannerId) {
      const isEventStaff = await this.ticketsRepository.hasAcceptedStaffRole(
        event.id,
        scannerId,
        ['SCANNER', 'MANAGER'],
      );
      if (!isEventStaff) {
        return {
          success: false,
          status: 'WRONG_EVENT',
          message: 'OTRO EVENTO',
        };
      }
    }

    const now = new Date();
    if (getEventPhase(event, now) === 'CLOSED') {
      return {
        success: false,
        status: 'EVENT_CLOSED',
        message: 'EVENTO CERRADO',
      };
    }

    if (ticket.status === 'USED') return usedResult(ticket.checkIn, scannerId);

    if (ticket.status !== 'VALID') {
      return { success: false, status: 'INVALID', message: 'INVÁLIDO' };
    }

    // Too early: the ticket stays valid for when the doors open.
    const opensAt = checkInOpensAt(event.startDate);
    if (now < opensAt) {
      return {
        success: false,
        status: 'NOT_STARTED',
        message: 'TODAVÍA NO',
        opensAt: opensAt.toISOString(),
      };
    }

    // A free ticket can be limited to come in early (until 01:00, say).
    const validUntil = ticket.freeTicketGrant?.validUntil;
    if (validUntil && now > validUntil) {
      return {
        success: false,
        status: 'EXPIRED',
        message: 'VENCIDA',
        validUntil: validUntil.toISOString(),
      };
    }

    let checkedIn: boolean;
    try {
      checkedIn = await this.ticketsRepository.processCheckInTransaction(
        ticket.id,
        scannerId,
        userAgent,
      );
    } catch (error) {
      // A simultaneous scan that got past the status check hits the unique
      // CheckIn.ticketId: for the door it is simply "already used".
      if (!isUniqueViolation(error)) throw error;
      checkedIn = false;
    }
    // Another scan won the race: it already committed its check-in.
    if (!checkedIn) {
      return usedResult(
        await this.ticketsRepository.findCheckIn(ticket.id),
        scannerId,
      );
    }

    return {
      success: true,
      status: 'VALID',
      message: 'VÁLIDO',
      event: ticket.ticketType.event.title,
      type: ticket.ticketType.name,
      isGuestList: ticket.isGuestList,
    };
  }

  async transferTicket(
    ticketId: string,
    currentUserId: string,
    targetUserId: string,
  ) {
    const targetUser = await this.ticketsRepository.findUserById(targetUserId);
    if (!targetUser) {
      throw new NotFoundException(
        'El usuario destino no existe. Pedile que se registre primero.',
      );
    }

    if (targetUser.id === currentUserId) {
      throw new BadRequestException(
        'No podés transferirte la entrada a vos mismo.',
      );
    }

    const ticket = await this.ticketsRepository.findTicketWithEvent(ticketId);

    if (!ticket || ticket.userId !== currentUserId) {
      throw new NotFoundException('La entrada no te pertenece o no existe.');
    }

    if (ticket.status !== 'VALID') {
      throw new ConflictException(
        'Solo se pueden transferir entradas válidas.',
      );
    }

    const { event } = ticket.ticketType;
    if (getEventPhase(event, new Date()) === 'CLOSED') {
      throw new ConflictException(
        'No se pueden transferir entradas de un evento finalizado o cancelado.',
      );
    }

    const newQrCode = randomUUID();
    const transferred = await this.ticketsRepository.transferTicket(
      ticketId,
      currentUserId,
      targetUser.id,
      newQrCode,
    );
    if (!transferred) {
      throw new ConflictException(
        'La entrada cambió mientras la transferías. Probá de nuevo.',
      );
    }

    await this.notificationsService.create({
      userId: targetUser.id,
      type: 'SYSTEM',
      title: 'Te transfirieron una entrada',
      message: `Recibiste una entrada para ${event.title}. La encontrás en Mis entradas.`,
      eventId: event.id,
      actionUrl: '/panel/tickets',
    });
    await this.mailService.queueTicketsEmail({
      to: targetUser.email,
      name: targetUser.name,
      tickets: [
        {
          id: ticket.id,
          qrCode: newQrCode,
          ticketTypeName: ticket.ticketType.name,
          ...eventForMail(event),
        },
      ],
    });
  }
}
