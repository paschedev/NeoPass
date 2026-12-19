import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { JobsOptions, Queue } from 'bullmq';
import { MercadoPagoConfig, Preference, Payment } from 'mercadopago';
import { PaymentsRepository } from './repositories/payments.repository';
import { TicketsService } from '../tickets/tickets.service';
import { Prisma } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { isValidWebhookSignature } from './webhook-signature';
import { NotificationsService } from '../notifications/notifications.service';
import { isStockLimitError } from '../prisma/prisma-errors';
import type {
  PaymentNotificationJob,
  PaymentPartsCheckJob,
} from './payments.processor';
import { calculatePromoterCommission } from './promoter-commission';
import {
  mercadoPagoFeeOf,
  releaseDaysOf,
  sumMercadoPagoFees,
} from './mercado-pago-fee';
import { feeDeviationOf } from '../orders/fee-adjustment';
import { useMercadoPagoApi } from './mercadopago-api';

type PreferenceBody = Parameters<Preference['create']>[0]['body'];
export type PreferenceItem = PreferenceBody['items'][number];

// 8 attempts, the last one about an hour after the notification.
const PAYMENT_JOB_OPTIONS: JobsOptions = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 30_000 },
};

@Injectable()
export class PaymentsService {
  private client: MercadoPagoConfig;
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly paymentsRepository: PaymentsRepository,
    private ticketsService: TicketsService,
    private readonly config: ConfigService,
    @InjectQueue('payments') private readonly paymentsQueue: Queue,
    private readonly notificationsService: NotificationsService,
  ) {
    useMercadoPagoApi(this.config);
    this.client = new MercadoPagoConfig({
      accessToken: this.config.getOrThrow<string>('MERCADOPAGO_ACCESS_TOKEN'),
    });
  }

  async createPreference(
    orderId: string,
    items: PreferenceItem[],
    marketplaceFee: number,
    sellerToken: string,
  ) {
    // Marketplace: the sale is collected with the organizer's OAuth token and
    // NeoPass keeps its share of the service fee through marketplace_fee.
    const preference = new Preference(
      new MercadoPagoConfig({ accessToken: sellerToken }),
    );

    try {
      const frontendUrl = this.config.getOrThrow<string>('FRONTEND_URL');
      const backendUrl = this.config.getOrThrow<string>('BACKEND_URL');
      // MP bloquea webhooks a localhost, lo omitimos en desarrollo local
      const isLocalBackend =
        backendUrl.includes('localhost') || backendUrl.includes('127.0.0.1');
      const body: PreferenceBody = {
        items,
        external_reference: orderId,
        back_urls: {
          success: `${frontendUrl}/checkout/success`,
          failure: `${frontendUrl}/checkout/failure`,
          pending: `${frontendUrl}/checkout/pending`,
        },
        auto_return: 'approved',
        ...(marketplaceFee > 0 && { marketplace_fee: marketplaceFee }),
        // Webhooks only: without source_news Mercado Pago also sends IPN
        // notifications, which carry no signature and get rejected.
        ...(!isLocalBackend && {
          notification_url: `${backendUrl}/payments/webhook?source_news=webhooks`,
        }),
      };

      const response = await preference.create({ body });

      return { initPoint: response.init_point };
    } catch (error) {
      this.logger.error('Error creating Mercado Pago preference', error);
      throw error;
    }
  }

  // Only checks the signature and queues the notification: Mercado Pago gets its
  // answer right away and the processing retries on its own if it fails.
  async enqueueNotification(notification: {
    signature?: string;
    requestId?: string;
    dataId?: string;
    type?: string;
    mpUserId?: string;
  }) {
    const isValid = isValidWebhookSignature({
      xSignature: notification.signature,
      xRequestId: notification.requestId,
      dataId: notification.dataId,
      secret: this.config.getOrThrow<string>('MERCADOPAGO_WEBHOOK_SECRET'),
    });
    if (!isValid) {
      this.logger.warn(
        `Rejected Mercado Pago webhook with an invalid signature (request ${notification.requestId})`,
      );
      throw new UnauthorizedException();
    }
    if (notification.type !== 'payment' || !notification.dataId) return;

    const job: PaymentNotificationJob = {
      paymentId: notification.dataId,
      mpUserId: notification.mpUserId,
    };
    await this.paymentsQueue.add('process-payment', job, PAYMENT_JOB_OPTIONS);
  }

  async processPaymentNotification(paymentId: string, mpUserId?: string) {
    // The payment lives in the seller's account: read it with the token of the
    // organizer that Mercado Pago names in the notification, if we know them.
    const sellerToken = mpUserId
      ? await this.paymentsRepository.findMercadoPagoTokenByUserId(mpUserId)
      : null;
    const client = sellerToken
      ? new MercadoPagoConfig({ accessToken: sellerToken })
      : this.client;

    const paymentData = await new Payment(client).get({ id: paymentId });
    if (paymentData.status !== 'approved') {
      return this.handleNotApprovedPayment(paymentId, paymentData, mpUserId);
    }

    const orderId = paymentData.external_reference;
    if (!orderId) {
      this.logger.warn(`Approved payment ${paymentId} has no order reference`);
      return;
    }

    const amount = paymentData.transaction_amount ?? 0;
    const mercadoPagoFee = mercadoPagoFeeOf(paymentData);

    // Two passes: if an expiration (or another webhook) changes the order
    // between reading and paying it, the second pass sees the new status.
    for (let pass = 0; pass < 2; pass++) {
      if (await this.paymentsRepository.isPaymentRegistered(paymentId)) {
        // Already paid: make sure the tickets mail is queued (a retry after a
        // failed enqueue lands here). Idempotent per order.
        return this.ticketsService.queueOrderTicketsEmail(orderId);
      }
      const order = await this.paymentsRepository.findOrderForPayment(orderId);
      if (!order) {
        this.logger.error(
          `Approved payment ${paymentId} references unknown order ${orderId}`,
        );
        return;
      }
      const payment = await this.paymentToRegister(
        order,
        paymentId,
        amount,
        mercadoPagoFee,
      );
      if (!payment) return;
      const organizerTerms = organizerTermsOf(order, payment, paymentData);

      try {
        const paid = await this.paymentsRepository.payOrderTransaction(
          {
            orderId,
            fromStatus: order.status,
            payment,
            promoterCommission: promoterCommissionOf(order),
            organizerTerms,
            feeDeviation: feeDeviationOf({
              ...order,
              mercadoPagoFee: payment.mercadoPagoFee,
            }),
          },
          (tx) => this.ticketsService.generateTicketsForOrder(orderId, tx),
        );
        if (paid) {
          this.logger.log(
            `Order ${orderId} marked as PAID and tickets generated.`,
          );
          await this.ticketsService.queueOrderTicketsEmail(orderId);
          await this.notifyReleaseTermChange(
            organizerTerms,
            paid.previousReleaseDays,
            paymentId,
          );
          return this.notifySale(orderId);
        }
      } catch (error) {
        if (!isStockLimitError(error)) throw error;
        return this.reportPaymentIssue(order, paymentId, 'OUT_OF_STOCK');
      }
    }
    throw new Error(
      `Order ${orderId} kept changing while processing payment ${paymentId}`,
    );
  }

  // An hour after the first part of a combined payment: if the order is
  // still unpaid and its parts don't reach the total, the rest never came.
  async checkPaymentParts(orderId: string) {
    const order = await this.paymentsRepository.findOrderForPayment(orderId);
    if (!order || order.status === 'PAID' || order.payment) return;
    const parts =
      await this.paymentsRepository.findApprovedPaymentParts(orderId);
    const received = sumAmounts(parts);
    if (parts.length === 0 || received.gte(order.totalAmount)) return;

    const paymentIds = parts.map((part) => part.providerPaymentId);
    await this.reportPaymentIssue(
      order,
      paymentIds.join(' y '),
      'INCOMPLETE_PAYMENT',
      { amount: received.toNumber(), parts: paymentIds },
    );
  }

  // What this approved payment registers as the order's payment: itself, or
  // the combined payment it completes. Null if there is nothing to register:
  // the payment needs review, or it is a part still waiting for the rest.
  private async paymentToRegister(
    order: OrderForPayment,
    paymentId: string,
    amount: number,
    mercadoPagoFee: Prisma.Decimal | null,
  ) {
    const comparison = asAmount(amount).cmp(order.totalAmount);
    if (comparison > 0 || amount <= 0) {
      await this.reportPaymentIssue(order, paymentId, 'AMOUNT_MISMATCH', {
        amount,
      });
      return null;
    }
    // A cancelled order can also have a payment: it was refunded.
    if (order.status === 'PAID' || order.payment) {
      // Mercado Pago notifies a payment more than once, and two of those
      // notifications can run at the same time: the other one may have paid
      // the order with this very payment after our first check. Only checked
      // here, so a normal purchase makes no extra query.
      if (await this.paymentsRepository.isPaymentRegistered(paymentId)) {
        return null;
      }
      await this.reportPaymentIssue(order, paymentId, 'DUPLICATE_PAYMENT');
      return null;
    }
    if (comparison === 0) {
      return { providerPaymentId: paymentId, amount, mercadoPagoFee };
    }
    return this.combinedPaymentToRegister(
      order,
      paymentId,
      amount,
      mercadoPagoFee,
    );
  }

  // A buyer who combines payment methods (account money and a card) pays
  // with one Mercado Pago payment per method, each for part of the total.
  // The order is paid once its approved parts add up to the total; until
  // then the part waits, and an hour later the organizer hears about it if
  // the rest never arrived.
  private async combinedPaymentToRegister(
    order: OrderForPayment,
    paymentId: string,
    amount: number,
    mercadoPagoFee: Prisma.Decimal | null,
  ) {
    const parts = await this.paymentsRepository.recordPaymentPart(order.id, {
      providerPaymentId: paymentId,
      amount,
      mercadoPagoFee,
    });
    const received = sumAmounts(parts);
    const comparison = received.cmp(order.totalAmount);
    if (comparison < 0) {
      this.logger.warn(
        `Payment ${paymentId} is part of a combined payment for order ${order.id}: ${received.toFixed(2)} of ${order.totalAmount.toFixed(2)} received`,
      );
      const job: PaymentPartsCheckJob = { orderId: order.id };
      await this.paymentsQueue.add('check-payment-parts', job, {
        ...PAYMENT_JOB_OPTIONS,
        delay: PAYMENT_PARTS_WAIT_MS,
        jobId: `payment-parts-${order.id}`,
      });
      return null;
    }
    if (comparison > 0) {
      await this.reportPaymentIssue(order, paymentId, 'AMOUNT_MISMATCH', {
        amount,
        parts: parts.map((part) => part.providerPaymentId),
      });
      return null;
    }
    return {
      providerPaymentId: null,
      amount: received,
      mercadoPagoFee: sumMercadoPagoFees(parts),
    };
  }

  // A payment showed that the organizer changed their release term (not the
  // first time we learn it): they hear that Mercado Pago's fee is now split
  // with the new one. Like the sale notice, a failure is logged, not retried.
  private async notifyReleaseTermChange(
    terms: ReturnType<typeof organizerTermsOf>,
    previousReleaseDays: number | null | undefined,
    paymentId: string,
  ) {
    const releaseDays = terms?.releaseDays;
    if (
      !terms ||
      releaseDays == null ||
      previousReleaseDays == null ||
      releaseDays === previousReleaseDays
    ) {
      return;
    }
    try {
      await this.notificationsService.createOnce({
        userId: terms.organizerId,
        type: 'SYSTEM',
        title: 'Cambió tu plazo de cobro',
        message: `Mercado Pago ahora te acredita las ventas ${releaseTermText(releaseDays)}. Repartimos su comisión según lo que te cobra: si alguna venta se cobró con el plazo anterior, la diferencia se ajusta en tus próximas ventas.`,
        metadata: {
          reason: 'RELEASE_TERM_CHANGE',
          paymentId,
          releaseDays,
          previousReleaseDays,
        },
        openGroupKey: `release-term:${paymentId}`,
      });
    } catch (error) {
      this.logger.error(
        `Could not notify the release term change of payment ${paymentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // The sale is already paid and its tickets are on their way: a notice that
  // cannot be saved is logged, never retried, so it can't hold up or repeat
  // the sale.
  private async notifySale(orderId: string) {
    try {
      await this.notificationsService.notifyPaidOrder(orderId);
    } catch (error) {
      this.logger.error(
        `Could not notify the sale of order ${orderId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // Leaves a trace of every payment that is not approved, and reverses the
  // order if the payment had paid it and was then refunded or charged back.
  private async handleNotApprovedPayment(
    paymentId: string,
    payment: MercadoPagoPayment,
    mpUserId?: string,
  ) {
    this.logger.warn(
      `Payment ${paymentId} for order ${payment.external_reference ?? '-'} is ${payment.status} (${payment.status_detail ?? '-'})`,
    );
    if (
      !payment.status ||
      !REVERSED_PAYMENT_STATUSES.includes(payment.status)
    ) {
      return;
    }

    const refund =
      await this.paymentsRepository.refundPaymentTransaction(paymentId);
    if (refund) {
      this.logger.log(
        refund.change === 'REVERSED'
          ? `Order ${refund.orderId} cancelled and its tickets voided: payment ${paymentId} is ${payment.status}`
          : `Order ${refund.orderId}, withdrawn by its buyer, is refunded: payment ${paymentId} is ${payment.status}`,
      );
      return;
    }

    // Nothing to reverse, but the approval of this payment (or of another
    // part of its order) may be processing right now, read from Mercado Pago
    // before the reversal and not saved yet. A minute later it is, so the
    // notification runs again then; once per payment, as the jobId repeats.
    const job: PaymentNotificationJob = { paymentId, mpUserId };
    await this.paymentsQueue.add('process-payment', job, {
      ...PAYMENT_JOB_OPTIONS,
      delay: REVERSAL_RECHECK_DELAY_MS,
      jobId: `reversal-recheck-${paymentId}`,
    });
  }

  // A payment Mercado Pago approved but that cannot be turned into tickets:
  // it is logged and the organizer gets a notification to refund it by hand,
  // only once even if Mercado Pago notifies the payment again.
  private async reportPaymentIssue(
    order: OrderForPayment,
    paymentId: string,
    reason: PaymentIssueReason,
    details: Prisma.InputJsonObject = {},
  ) {
    this.logger.error(
      `Payment ${paymentId} for order ${order.id} needs review: ${reason}`,
    );
    const event = order.orderItems[0]?.ticketType.event;
    if (!event) return;

    await this.notificationsService.createOnce({
      userId: event.organizerId,
      type: 'SYSTEM',
      eventId: event.id,
      actionUrl: `/panel/eventos/${event.id}`,
      ...PAYMENT_ISSUE_MESSAGES[reason](paymentId),
      metadata: { reason, orderId: order.id, paymentId, ...details },
      openGroupKey: `payment-issue:${reason}:${paymentId}`,
    });
  }
}

type MercadoPagoPayment = Awaited<ReturnType<Payment['get']>>;

type OrderForPayment = NonNullable<
  Awaited<ReturnType<PaymentsRepository['findOrderForPayment']>>
>;

// What Mercado Pago charges the order's organizer, as this payment shows it:
// its fee as a fraction of what was paid and the release term they chose.
// Null if Mercado Pago didn't report a fee, so a gap never erases them.
function organizerTermsOf(
  order: OrderForPayment,
  payment: {
    amount: number | Prisma.Decimal;
    mercadoPagoFee: Prisma.Decimal | null;
  },
  paymentData: MercadoPagoPayment,
) {
  const organizerId = order.orderItems[0]?.ticketType.event.organizerId;
  const { mercadoPagoFee } = payment;
  if (!organizerId || !mercadoPagoFee?.gt(0) || !paymentData.date_approved) {
    return null;
  }
  return {
    organizerId,
    feeRate: mercadoPagoFee
      .div(payment.amount)
      .toDecimalPlaces(5, Prisma.Decimal.ROUND_HALF_UP),
    releaseDays: releaseDaysOf(paymentData),
    approvedAt: new Date(paymentData.date_approved),
  };
}

// "al instante", "en 1 día", "en 35 días".
function releaseTermText(days: number) {
  if (days === 0) return 'al instante';
  return `en ${days} ${days === 1 ? 'día' : 'días'}`;
}

// What the order's promoter earns with it, if it came through a promoter.
function promoterCommissionOf(order: OrderForPayment) {
  if (!order.promoter) return null;
  return {
    promoterId: order.promoter.id,
    amount: calculatePromoterCommission(order.promoter, {
      ticketAmount: order.ticketAmount,
      ticketCount: order.orderItems.reduce(
        (sum, item) => sum + item.quantity,
        0,
      ),
    }),
  };
}

// Statuses that undo money Mercado Pago had approved.
const REVERSED_PAYMENT_STATUSES = ['refunded', 'charged_back', 'cancelled'];

// How long the first part of a combined payment waits for the rest before the
// organizer hears about it.
const PAYMENT_PARTS_WAIT_MS = 60 * 60 * 1000;

// How long a reversal that found nothing to reverse waits before reading the
// payment again: far longer than an approval takes to be saved.
const REVERSAL_RECHECK_DELAY_MS = 60 * 1000;

type PaymentIssueReason =
  | 'AMOUNT_MISMATCH'
  | 'INCOMPLETE_PAYMENT'
  | 'DUPLICATE_PAYMENT'
  | 'OUT_OF_STOCK';

const PAYMENT_ISSUE_MESSAGES: Record<
  PaymentIssueReason,
  (paymentId: string) => { title: string; message: string }
> = {
  AMOUNT_MISMATCH: (paymentId) => ({
    title: 'Pago con un monto distinto',
    message: `Mercado Pago aprobó el pago ${paymentId} por un monto distinto al de la orden. No se emitieron entradas: revisalo y reembolsalo si corresponde.`,
  }),
  INCOMPLETE_PAYMENT: (paymentIds) => ({
    title: 'Pago incompleto',
    message: `El comprador combinó medios de pago y en una hora llegó solo una parte del total (N.° de operación ${paymentIds} en Mercado Pago). No se emitieron entradas: revisalo en tu Mercado Pago y reembolsalo si corresponde.`,
  }),
  DUPLICATE_PAYMENT: (paymentId) => ({
    title: 'Pago duplicado',
    message: `La orden ya tenía un pago registrado y Mercado Pago aprobó otro (${paymentId}). No se emitieron entradas nuevas: reembolsalo desde tu cuenta de Mercado Pago.`,
  }),
  OUT_OF_STOCK: (paymentId) => ({
    title: 'Pago sin entradas disponibles',
    message: `Llegó el pago ${paymentId} de una orden vencida y ya no quedan entradas. No se emitieron entradas: reembolsalo desde tu cuenta de Mercado Pago.`,
  }),
};

// Mercado Pago reports amounts as floats: compare them at cent precision.
function asAmount(amount: number) {
  return new Prisma.Decimal(amount).toDecimalPlaces(2);
}

function sumAmounts(parts: { amount: Prisma.Decimal }[]) {
  return parts.reduce(
    (sum, part) => sum.plus(part.amount),
    new Prisma.Decimal(0),
  );
}
