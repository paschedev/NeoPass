import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { MailService } from '../mail/mail.service';
import type { WithdrawalForMail } from '../mail/templates/withdrawal-emails';
import { NotificationsService } from '../notifications/notifications.service';
import { EventAccessService } from '../events/event-access.service';
import { organizerDisplayName } from '../common/organizer-name';
import { isUniqueViolation } from '../prisma/prisma-errors';
import {
  OrderForWithdrawal,
  WithdrawalsRepository,
} from './repositories/withdrawals.repository';
import {
  operationsOf,
  ticketSummaryOf,
  WITHDRAWAL_BLOCKED_MESSAGES,
  withdrawalBlocker,
} from './withdrawal-window';
import { withdrawalCode } from './withdrawal-code';

// A fresh code if the random one is already taken (about one in a billion).
const CODE_ATTEMPTS = 3;

const alreadyRequested = (code: string) =>
  new ConflictException(
    `Ya pediste el arrepentimiento de esta compra (código ${code}).`,
  );

// The event of the order: an order has tickets of a single event.
function eventOf(order: OrderForWithdrawal) {
  const event = order.orderItems[0]?.ticketType.event;
  if (!event) throw new Error(`Order ${order.id} has no items`);
  return event;
}

// The buyer's withdrawal from a purchase (art. 1110 of the Civil and
// Commercial Code): asked from any of its tickets, it voids the whole order.
@Injectable()
export class WithdrawalsService {
  private readonly logger = new Logger(WithdrawalsService.name);

  constructor(
    private readonly withdrawalsRepository: WithdrawalsRepository,
    private readonly mailService: MailService,
    private readonly notificationsService: NotificationsService,
    private readonly eventAccess: EventAccessService,
  ) {}

  // Only the buyer, from a ticket of the purchase still in their hands: any
  // other ticket is not found. The conditions are checked here and the
  // transaction checks again the ones that can change under it.
  async withdraw(ticketId: string, userId: string) {
    const order = await this.withdrawalsRepository.findOrderOfTicket(
      ticketId,
      userId,
    );
    if (!order) {
      throw new NotFoundException('La entrada no te pertenece o no existe.');
    }
    if (order.withdrawal) throw alreadyRequested(order.withdrawal.code);
    const blocker = withdrawalBlocker(
      { ...order, event: eventOf(order) },
      new Date(),
    );
    if (blocker) {
      throw new ConflictException(WITHDRAWAL_BLOCKED_MESSAGES[blocker]);
    }

    const withdrawal = await this.createWithdrawal(order);
    if (!withdrawal) {
      // Another tab or a double tap got there first, or a ticket changed.
      const current = await this.withdrawalsRepository.findOrderOfTicket(
        ticketId,
        userId,
      );
      if (current?.withdrawal) throw alreadyRequested(current.withdrawal.code);
      throw new ConflictException(
        'La compra cambió mientras pedías el arrepentimiento. Recargá la página y probá de nuevo.',
      );
    }

    await this.announce(order, withdrawal);
    return { code: withdrawal.code };
  }

  // The event's withdrawals, for whoever sees its sales.
  async listForEvent(eventId: string, userId: string) {
    await this.eventAccess.assertCan(eventId, userId, 'VIEW_SALES');
    const rows = await this.withdrawalsRepository.findForEvent(eventId);
    return rows.map(({ order, user, amount, ...withdrawal }) => ({
      ...withdrawal,
      amount: amount.toNumber(),
      buyer: user,
      tickets: order.orderItems.reduce((sum, item) => sum + item.quantity, 0),
      operations: operationsOf(order),
    }));
  }

  private async createWithdrawal(order: OrderForWithdrawal) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.withdrawalsRepository.withdrawTransaction({
          orderId: order.id,
          userId: order.userId,
          code: withdrawalCode(),
          amount: order.totalAmount,
        });
      } catch (error) {
        if (!isUniqueViolation(error) || attempt === CODE_ATTEMPTS) {
          throw error;
        }
      }
    }
  }

  // After the commit: the receipt to the buyer and the notice to the
  // organizer, by mail and in the app. The withdrawal already happened, so a
  // step that fails is logged and doesn't undo it; the buyer sees the code in
  // "Mis entradas" anyway.
  private async announce(
    order: OrderForWithdrawal,
    withdrawal: { id: string; code: string },
  ) {
    const event = eventOf(order);
    const operations = operationsOf(order);
    const forMail: WithdrawalForMail = {
      code: withdrawal.code,
      amount: order.totalAmount.toNumber(),
      eventName: event.title,
      tickets: ticketSummaryOf(order.orderItems),
    };
    await this.safely('the receipt mail', order.id, () =>
      this.mailService.queueWithdrawalReceipt(
        {
          to: order.user.email,
          name: order.user.name,
          organizerName: organizerDisplayName(event.organizer),
          withdrawal: forMail,
        },
        `withdrawal-receipt-${withdrawal.id}`,
      ),
    );
    await this.safely("the organizer's mail", order.id, () =>
      this.mailService.queueWithdrawalNotice(
        {
          to: event.organizer.email,
          name: event.organizer.name,
          buyer: order.user,
          operations,
          eventId: event.id,
          withdrawal: forMail,
        },
        `withdrawal-notice-${withdrawal.id}`,
      ),
    );
    await this.safely("the organizer's notice", order.id, () =>
      this.notificationsService.notifyPurchaseWithdrawal({
        orderId: order.id,
        code: withdrawal.code,
        amount: order.totalAmount,
        buyer: order.user,
        operations,
        event: {
          id: event.id,
          title: event.title,
          organizerId: event.organizer.id,
        },
      }),
    );
  }

  private async safely(
    what: string,
    orderId: string,
    step: () => Promise<unknown>,
  ) {
    try {
      await step();
    } catch (error) {
      this.logger.error(
        `Could not queue ${what} of the withdrawal from order ${orderId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
