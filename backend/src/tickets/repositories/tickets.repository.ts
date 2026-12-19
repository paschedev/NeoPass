import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Prisma, StaffRole } from '@prisma/client';
import { ORGANIZER_NAME_SELECT } from '../../common/organizer-name';

// What the tickets mail shows about the event.
const EVENT_FOR_MAIL = {
  title: true,
  startDate: true,
  venueName: true,
  venueAddress: true,
  venueCity: true,
} satisfies Prisma.EventSelect;

// When and by whom a ticket was scanned, for "YA INGRESÓ" at the door.
const CHECK_IN_FOR_DOOR = {
  checkedAt: true,
  scannerId: true,
  scanner: { select: { name: true } },
} satisfies Prisma.CheckInSelect;

// What "Mis entradas" needs about a ticket's order to offer the withdrawal.
const ORDER_FOR_MY_TICKETS = {
  userId: true,
  status: true,
  totalAmount: true,
  payment: { select: { status: true, createdAt: true } },
  tickets: {
    select: {
      status: true,
      userId: true,
      isGuestList: true,
      freeTicketGrantId: true,
    },
  },
  orderItems: {
    select: { quantity: true, ticketType: { select: { name: true } } },
  },
  withdrawal: { select: { code: true, refundedAt: true } },
} satisfies Prisma.OrderSelect;

// Free tickets sent to a mailbox (see `emailKey` in the schema).
const freeTicketsTo = (emailKey: string) =>
  ({
    userId: null,
    freeTicketGrant: { recipientEmailKey: emailKey },
  }) satisfies Prisma.TicketWhereInput;

@Injectable()
export class TicketsRepository {
  constructor(private prisma: PrismaService) {}

  async findOrderWithItems(orderId: string, tx: Prisma.TransactionClient) {
    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        id: true,
        userId: true,
        orderItems: { select: { ticketTypeId: true, quantity: true } },
      },
    });
  }

  async createTickets(
    ticketData: Prisma.TicketCreateManyInput[],
    tx: Prisma.TransactionClient,
  ) {
    return tx.ticket.createMany({ data: ticketData });
  }

  // Whether the account proved it controls its email, and which mailbox that
  // email reaches.
  findAccountEmail(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: { emailKey: true, emailVerifiedAt: true },
    });
  }

  // Only what "Mis entradas" shows: the QR is the holder's own. With
  // `freeTicketsEmailKey`, also the free tickets sent to that mailbox, which
  // belong to no account.
  async findMyTickets(userId: string, freeTicketsEmailKey: string | null) {
    return this.prisma.ticket.findMany({
      where: {
        OR: [
          { userId },
          ...(freeTicketsEmailKey === null
            ? []
            : [freeTicketsTo(freeTicketsEmailKey)]),
        ],
      },
      select: {
        id: true,
        status: true,
        qrCode: true,
        freeTicketGrant: { select: { validUntil: true } },
        // Whether the buyer can withdraw from the purchase, or already did.
        // Never leaves the server as is: other holders' ids are in it.
        order: { select: ORDER_FOR_MY_TICKETS },
        ticketType: {
          select: {
            name: true,
            event: {
              select: {
                title: true,
                startDate: true,
                endDate: true,
                status: true,
                venueName: true,
                // For the notice of a deleted event: who deleted it and how
                // to reach the organizer.
                deletedAt: true,
                deletedById: true,
                deletionContactEmail: true,
                organizerId: true,
                organizer: { select: ORGANIZER_NAME_SELECT },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // The free tickets sent to that mailbox that still let someone in: not
  // used or cancelled, and their event neither over nor deleted.
  countUsableFreeTickets(emailKey: string, now: Date) {
    return this.prisma.ticket.count({
      where: {
        ...freeTicketsTo(emailKey),
        status: 'VALID',
        ticketType: {
          event: {
            deletedAt: null,
            status: { notIn: ['FINISHED', 'CANCELLED'] },
            endDate: { gt: now },
          },
        },
      },
    });
  }

  async findTicketForValidation(qrCode: string) {
    return this.prisma.ticket.findUnique({
      where: { qrCode },
      select: {
        id: true,
        status: true,
        isGuestList: true,
        freeTicketGrant: { select: { validUntil: true } },
        checkIn: { select: CHECK_IN_FOR_DOOR },
        ticketType: {
          select: {
            name: true,
            event: {
              select: {
                id: true,
                organizerId: true,
                status: true,
                title: true,
                startDate: true,
                endDate: true,
                deletedAt: true,
              },
            },
          },
        },
      },
    });
  }

  async findTicketWithEvent(ticketId: string) {
    return this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        ticketType: {
          select: {
            name: true,
            event: {
              select: {
                id: true,
                status: true,
                endDate: true,
                deletedAt: true,
                ...EVENT_FOR_MAIL,
              },
            },
          },
        },
      },
    });
  }

  async findOrderTicketsForMail(orderId: string) {
    return this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        user: { select: { email: true, name: true } },
        tickets: {
          select: {
            id: true,
            qrCode: true,
            ticketType: {
              select: { name: true, event: { select: EVENT_FOR_MAIL } },
            },
          },
        },
      },
    });
  }

  async processCheckInTransaction(
    ticketId: string,
    scannerId: string,
    userAgent: string | undefined,
  ) {
    // Conditional on VALID: of two simultaneous scans only one marks the
    // ticket as used. Returns false if it was already used.
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.ticket.updateMany({
        where: { id: ticketId, status: 'VALID' },
        data: { status: 'USED', usedAt: new Date() },
      });
      if (count === 0) return false;

      await tx.checkIn.create({
        data: {
          ticketId: ticketId,
          scannerId: scannerId,
          deviceInfo: userAgent || 'Unknown Device',
        },
      });
      return true;
    });
  }

  findCheckIn(ticketId: string) {
    return this.prisma.checkIn.findUnique({
      where: { ticketId },
      select: CHECK_IN_FOR_DOOR,
    });
  }

  async hasAcceptedStaffRole(
    eventId: string,
    userId: string,
    roles: StaffRole[],
  ) {
    const staff = await this.prisma.eventStaff.findFirst({
      where: { eventId, userId, role: { in: roles }, status: 'ACCEPTED' },
      select: { id: true },
    });
    return staff !== null;
  }

  // Moves a still-valid ticket to its new owner with a fresh QR, so the one the
  // previous owner has (mail, screenshots) stops working. Conditional on owner
  // and status: returns false if the ticket changed in the meantime.
  async transferTicket(
    ticketId: string,
    currentUserId: string,
    newUserId: string,
    newQrCode: string,
  ) {
    const { count } = await this.prisma.ticket.updateMany({
      where: { id: ticketId, userId: currentUserId, status: 'VALID' },
      data: { userId: newUserId, qrCode: newQrCode },
    });
    return count === 1;
  }

  async findUserById(id: string) {
    return this.prisma.user.findUnique({
      where: { id },
      select: { id: true, email: true, name: true },
    });
  }
}
