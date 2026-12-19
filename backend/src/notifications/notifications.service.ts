import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SUPPORT_EMAIL } from '../mail/mail-addresses';
import {
  operationsText,
  WITHDRAWAL_REFUND_INSTRUCTION,
} from '../mail/templates/withdrawal-emails';
import { formatPesos } from '../common/amounts';
import { ListNotificationsQueryDto } from './dto/list-notifications-query.dto';
import {
  AddingNotice,
  NewNotification,
  NotificationsRepository,
} from './repositories/notifications.repository';
import {
  ChangedEvent,
  eventChangeNotice,
  EventChanges,
} from './event-change-notices';
import {
  eventSalesNotice,
  promoterSalesNotice,
  purchaseNotice,
} from './sale-notices';

export type AdminTicketNotice = {
  code: string;
  ownerId: string | null;
  typeName: string;
  purchased: boolean;
  event: { id: string; title: string; organizerId: string };
};

@Injectable()
export class NotificationsService {
  constructor(
    private readonly notificationsRepository: NotificationsRepository,
  ) {}

  create(notification: NewNotification) {
    return this.notificationsRepository.create(notification);
  }

  createOnce(notification: NewNotification & { openGroupKey: string }) {
    return this.notificationsRepository.createOnce(notification);
  }

  // After an order is paid: the event's owner and its co-organizers who can
  // see sales hear about it, and so does the promoter whose link sold it
  // (both notices add up while unread); the buyer gets their confirmation.
  async notifyPaidOrder(orderId: string) {
    const order =
      await this.notificationsRepository.findOrderForSaleNotices(orderId);
    const event = order?.orderItems[0]?.ticketType.event;
    if (!order || !event) return;

    const tickets = order.orderItems.reduce(
      (sum, item) => sum + item.quantity,
      0,
    );
    const sellers = new Set([
      event.organizerId,
      ...event.staff.map((member) => member.userId),
    ]);
    const adding: AddingNotice[] = [...sellers].map((userId) => ({
      userId,
      openGroupKey: `sales:${event.id}`,
      type: 'EVENT_SALES',
      eventId: event.id,
      actionUrl: `/panel/eventos/${event.id}`,
      tickets,
      amount: order.ticketAmount,
      describe: (totals) => eventSalesNotice(event.title, totals),
    }));
    if (order.promoter) {
      adding.push({
        userId: order.promoter.userId,
        openGroupKey: `promoter-sales:${order.promoter.id}`,
        type: 'PROMOTER_SALE',
        eventId: event.id,
        actionUrl: `/panel/rpp/${event.id}`,
        tickets,
        amount: order.promoterCommission ?? new Prisma.Decimal(0),
        describe: (totals) => promoterSalesNotice(event.title, totals),
      });
    }

    await this.notificationsRepository.saveSaleNotices(adding, [
      {
        userId: order.userId,
        type: 'TICKET_PURCHASE',
        eventId: event.id,
        actionUrl: '/panel/tickets',
        ...purchaseNotice(event.title, tickets),
      },
    ]);
  }

  // After a published event changes date or place, whoever holds tickets
  // hears about it (not the person who changed it).
  notifyEventChange(
    event: ChangedEvent & { id: string },
    actorId: string,
    changes: EventChanges,
  ) {
    const notice = (date: boolean, place: boolean, map: boolean) =>
      eventChangeNotice(event, { date, place, map });
    return this.notificationsRepository.notifyEventChange({
      eventId: event.id,
      actorId,
      changes,
      titles: {
        changes: notice(true, false, false).title,
        map: notice(false, false, true).title,
      },
      messages: {
        date: notice(true, false, false).message,
        place: notice(false, true, false).message,
        both: notice(true, true, false).message,
        dateAndMap: notice(true, false, true).message,
        map: notice(false, false, true).message,
      },
    });
  }

  // Whoever holds valid tickets of a deleted event: the ticket stays in
  // "Mis entradas" with the notice and the organizer's contact.
  notifyEventDeleted(
    event: { id: string; title: string },
    actorId: string,
    byNeoPass: boolean,
  ) {
    return this.notificationsRepository.notifyTicketHolders({
      eventId: event.id,
      actorId,
      title: byNeoPass
        ? `NeoPass dio de baja ${event.title}`
        : `Se eliminó ${event.title}`,
      message:
        'Tu entrada ya no sirve para entrar. En Mis entradas tenés el contacto del organizador para cualquier consulta o devolución.',
    });
  }

  // NeoPass brought a deleted event back. Those told their tickets no longer
  // worked hear they work again, unless the event can't be attended anymore;
  // its organizer always hears about it.
  async notifyEventRestored(
    event: { id: string; title: string; organizerId: string },
    actorId: string,
    ticketsWorkAgain: boolean,
  ) {
    if (ticketsWorkAgain) {
      await this.notificationsRepository.notifyTicketHolders({
        eventId: event.id,
        actorId,
        title: `Volvió ${event.title}`,
        message:
          'Tu entrada vuelve a servir para entrar. La tenés en Mis entradas.',
      });
    }
    await this.notificationsRepository.create({
      userId: event.organizerId,
      type: 'EVENT_UPDATE',
      title: `NeoPass restauró ${event.title}`,
      message:
        'Tu evento volvió a estar como antes de que lo eliminaran. Si todavía no terminó, se pueden comprar entradas de nuevo.',
      eventId: event.id,
      actionUrl: `/panel/eventos/${event.id}`,
    });
  }

  // NeoPass annulled or reactivated a ticket from its admin panel: its owner,
  // if it is in an account, and the event's organizer hear about it, never
  // the reason. Refunding a purchase is up to the organizer.
  async notifyTicketCancellation(
    ticket: AdminTicketNotice,
    change: 'CANCELLED' | 'REACTIVATED',
  ) {
    const { code, ownerId, typeName, purchased, event } = ticket;
    const cancelled = change === 'CANCELLED';
    if (ownerId) {
      await this.notificationsRepository.create({
        userId: ownerId,
        type: 'SYSTEM',
        title: cancelled
          ? 'NeoPass anuló tu entrada'
          : 'Tu entrada volvió a valer',
        message: cancelled
          ? `Tu entrada ${code} para ${event.title} ya no sirve para entrar. Si creés que es un error, escribinos a ${SUPPORT_EMAIL}.`
          : `Tu entrada ${code} para ${event.title} vuelve a servir para entrar. La tenés en Mis entradas.`,
        eventId: event.id,
        actionUrl: '/panel/tickets',
      });
    }
    const what = purchased ? 'La entrada' : 'El QR free';
    await this.notificationsRepository.create({
      userId: event.organizerId,
      type: 'EVENT_UPDATE',
      title: cancelled
        ? `NeoPass anuló una entrada de ${event.title}`
        : `NeoPass reactivó una entrada de ${event.title}`,
      message: cancelled
        ? `${what} ${code} (${typeName}) ya no sirve para entrar.${purchased ? ' Si corresponde devolver el pago, lo hacés desde Mercado Pago.' : ''}`
        : `${what} ${code} (${typeName}) vuelve a servir para entrar.`,
      eventId: event.id,
      actionUrl: `/panel/eventos/${event.id}`,
    });
  }

  // A buyer withdrew from a purchase: the event's organizer has to refund it
  // (the same data goes by mail). Once per order.
  async notifyPurchaseWithdrawal(withdrawal: {
    orderId: string;
    code: string;
    amount: Prisma.Decimal;
    buyer: { name: string; email: string };
    operations: string[];
    event: { id: string; title: string; organizerId: string };
  }) {
    const { orderId, code, buyer, operations, event } = withdrawal;
    const amount = formatPesos(withdrawal.amount.toNumber());
    await this.notificationsRepository.createOnce({
      userId: event.organizerId,
      type: 'SYSTEM',
      title: `Arrepentimiento en ${event.title}`,
      message: `${buyer.name} (${buyer.email}) se arrepintió de su compra (código ${code}) y sus entradas ya están anuladas. ${WITHDRAWAL_REFUND_INSTRUCTION} Monto: ${amount}. Operación de Mercado Pago: ${operationsText(operations)}.`,
      eventId: event.id,
      actionUrl: `/panel/eventos/${event.id}`,
      metadata: { reason: 'PURCHASE_WITHDRAWAL', orderId, code },
      openGroupKey: `withdrawal:${orderId}`,
    });
  }

  // NeoPass gave a ticket a new QR: the owner learns why the old one stopped
  // working.
  async notifyTicketQrChanged(
    ownerId: string,
    event: { id: string; title: string },
  ) {
    await this.notificationsRepository.create({
      userId: ownerId,
      type: 'SYSTEM',
      title: 'Tu entrada tiene un QR nuevo',
      message: `El QR anterior de tu entrada para ${event.title} ya no sirve. Usá el nuevo: lo tenés en Mis entradas y en tu correo.`,
      eventId: event.id,
      actionUrl: '/panel/tickets',
    });
  }

  async findFeed(
    userId: string,
    { cursor, limit, onlyRequests }: ListNotificationsQueryDto,
  ) {
    if (
      cursor &&
      !(await this.notificationsRepository.belongsTo(cursor, userId))
    ) {
      throw new BadRequestException(
        'No pudimos seguir cargando los avisos. Recargá la página.',
      );
    }
    const [rows, unreadCount] = await Promise.all([
      this.notificationsRepository.findPage(userId, {
        cursor,
        take: limit + 1,
        type: onlyRequests ? 'STAFF_INVITE' : undefined,
      }),
      this.notificationsRepository.countUnread(userId),
    ]);
    const items = rows.slice(0, limit);
    return {
      items,
      nextCursor: rows.length > limit ? items[items.length - 1].id : null,
      unreadCount,
    };
  }

  markAsRead(id: string, userId: string) {
    return this.notificationsRepository.markAsRead(id, userId);
  }

  markAllAsRead(userId: string) {
    return this.notificationsRepository.markAllAsRead(userId);
  }

  delete(id: string, userId: string) {
    return this.notificationsRepository.delete(id, userId);
  }

  async updateStaffInviteStatus(
    userId: string,
    eventStaffId: string,
    status: 'ACCEPTED' | 'REJECTED',
  ) {
    await this.notificationsRepository.markStaffInviteAnswered(
      userId,
      eventStaffId,
      status,
    );
  }
}
