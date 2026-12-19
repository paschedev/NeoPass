import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { reverseOrderSale } from '../../payments/repositories/order-sale';
import { ORGANIZER_NAME_SELECT } from '../../common/organizer-name';

// What deciding on a withdrawal and announcing it need about the order.
const ORDER_FOR_WITHDRAWAL = {
  id: true,
  userId: true,
  status: true,
  totalAmount: true,
  user: { select: { name: true, email: true } },
  payment: {
    select: { status: true, createdAt: true, providerPaymentId: true },
  },
  paymentParts: {
    select: { providerPaymentId: true },
    orderBy: { createdAt: 'asc' },
  },
  tickets: {
    select: {
      status: true,
      userId: true,
      isGuestList: true,
      freeTicketGrantId: true,
    },
  },
  orderItems: {
    select: {
      quantity: true,
      ticketType: {
        select: {
          name: true,
          event: {
            select: {
              id: true,
              title: true,
              status: true,
              startDate: true,
              endDate: true,
              deletedAt: true,
              organizer: {
                select: { id: true, email: true, ...ORGANIZER_NAME_SELECT },
              },
            },
          },
        },
      },
    },
  },
  withdrawal: { select: { code: true } },
} satisfies Prisma.OrderSelect;

export type OrderForWithdrawal = Prisma.OrderGetPayload<{
  select: typeof ORDER_FOR_WITHDRAWAL;
}>;

// A ticket of the order changed hands or status while the withdrawal ran.
class TicketsChangedError extends Error {}

@Injectable()
export class WithdrawalsRepository {
  constructor(private readonly prisma: PrismaService) {}

  // The order of a ticket the user holds and bought themselves; null for
  // anyone else's purchase, a ticket they were given or a free ticket.
  async findOrderOfTicket(ticketId: string, userId: string) {
    const ticket = await this.prisma.ticket.findFirst({
      where: { id: ticketId, userId, order: { userId } },
      select: { order: { select: ORDER_FOR_WITHDRAWAL } },
    });
    return ticket?.order ?? null;
  }

  // Cancels the paid order and voids all of its tickets at once, as a refund
  // does, but the payment stays approved until Mercado Pago reports the
  // refund. Conditional on the order still being paid and on every ticket
  // still being valid and in the buyer's hands: of a withdrawal and a
  // transfer, a scan or a refund at the same time, only one wins. Returns
  // the withdrawal, or null if the order changed in the meantime.
  async withdrawTransaction({
    orderId,
    userId,
    code,
    amount,
  }: {
    orderId: string;
    userId: string;
    code: string;
    amount: Prisma.Decimal;
  }) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.order.updateMany({
          where: { id: orderId, userId, status: 'PAID' },
          data: { status: 'CANCELLED' },
        });
        if (count === 0) return null;

        const tickets = await tx.ticket.count({ where: { orderId } });
        const { count: voided } = await tx.ticket.updateMany({
          where: { orderId, userId, status: 'VALID' },
          data: { status: 'REFUNDED' },
        });
        if (voided !== tickets) throw new TicketsChangedError();

        await reverseOrderSale(tx, orderId);
        return tx.purchaseWithdrawal.create({
          data: { orderId, userId, code, amount },
          select: { id: true, code: true, createdAt: true },
        });
      });
    } catch (error) {
      if (error instanceof TicketsChangedError) return null;
      throw error;
    }
  }

  // The event's withdrawals, newest first, for its sales team: who withdrew,
  // how much has to be refunded, the Mercado Pago operations to refund and
  // whether Mercado Pago already reported the refund.
  findForEvent(eventId: string) {
    return this.prisma.purchaseWithdrawal.findMany({
      where: { order: { orderItems: { some: { ticketType: { eventId } } } } },
      select: {
        id: true,
        code: true,
        amount: true,
        createdAt: true,
        refundedAt: true,
        user: { select: { name: true, email: true } },
        order: {
          select: {
            payment: { select: { providerPaymentId: true } },
            paymentParts: {
              select: { providerPaymentId: true },
              orderBy: { createdAt: 'asc' },
            },
            orderItems: { select: { quantity: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
}
