import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { EventStatus, Prisma } from '@prisma/client';
import { getSaleWindowStatus } from '../events/batch-sale-status';
import type { PreferenceItem } from '../payments/payments.service';
import { splitServiceFee } from './service-fee-split';

export type CheckoutTicketType = {
  id: string;
  name: string;
  price: Prisma.Decimal;
  stock: number;
  sold: number;
  reserved: number;
  removedFromSaleAt: Date | null;
  batch: {
    isVisible: boolean;
    publishAt: Date | null;
    closeAt: Date | null;
  } | null;
  event: {
    id: string;
    title: string;
    status: EventStatus;
    endDate: Date;
    deletedAt: Date | null;
    neoPassFeePercentage: Prisma.Decimal;
    organizer: { mercadoPagoFeeRate: Prisma.Decimal | null };
  };
};

export type CheckoutOrderItem = {
  ticketTypeId: string;
  quantity: number;
  unitPrice: Prisma.Decimal;
};

// Every price in NeoPass is in Argentine pesos.
const CURRENCY_ID = 'ARS';

// Checks that every requested ticket can be sold right now and prices the
// order with the database values: the tickets, the service fee the buyer pays
// and NeoPass's share of it (both rounded to cents), and the items Mercado Pago
// charges. The stock check here gives the buyer a clear answer; the database
// CHECK is what prevents overselling.
// The items come out in ticket type id order, whatever order the buyer sent:
// every purchase, payment and release locks ticket types in that same order,
// so two of them sharing types can't deadlock.
export function buildCheckoutOrder<T extends CheckoutTicketType>(
  items: { ticketTypeId: string; quantity: number }[],
  ticketTypes: T[],
  now: Date,
) {
  const ticketTypesById = new Map(ticketTypes.map((type) => [type.id, type]));
  let event: T['event'] | undefined;
  let ticketAmount = new Prisma.Decimal(0);
  const orderItems: CheckoutOrderItem[] = [];
  const mpItems: PreferenceItem[] = [];
  const inLockOrder = [...items].sort((a, b) =>
    a.ticketTypeId < b.ticketTypeId
      ? -1
      : a.ticketTypeId > b.ticketTypeId
        ? 1
        : 0,
  );

  for (const item of inLockOrder) {
    const ticketType = ticketTypesById.get(item.ticketTypeId);
    if (!ticketType) {
      throw new NotFoundException('La entrada seleccionada no existe.');
    }
    // One order = one event: the fee and the organizer who gets paid come from it.
    if (event && event.id !== ticketType.event.id) {
      throw new BadRequestException(
        'Una orden solo puede tener entradas de un evento.',
      );
    }
    event = ticketType.event;

    if (event.status !== 'PUBLISHED' || event.deletedAt !== null) {
      throw new ConflictException('El evento no está a la venta.');
    }
    if (event.endDate < now) {
      throw new ConflictException('El evento ya terminó.');
    }
    if (
      !ticketType.batch ||
      getSaleWindowStatus(ticketType.batch, event.endDate, now) !== 'OPEN'
    ) {
      throw new ConflictException(
        'Esta tanda no está a la venta en este momento.',
      );
    }
    if (ticketType.removedFromSaleAt) {
      throw new ConflictException('Esta entrada ya no está a la venta.');
    }
    const available = ticketType.stock - ticketType.sold - ticketType.reserved;
    if (available < item.quantity) {
      throw new ConflictException(
        `No quedan suficientes entradas de ${ticketType.name}.`,
      );
    }

    ticketAmount = ticketAmount.add(ticketType.price.mul(item.quantity));
    orderItems.push({
      ticketTypeId: ticketType.id,
      quantity: item.quantity,
      unitPrice: ticketType.price,
    });
    mpItems.push({
      id: ticketType.id,
      title: `${event.title} - ${ticketType.name}`,
      quantity: item.quantity,
      unit_price: ticketType.price.toNumber(),
      currency_id: CURRENCY_ID,
    });
  }

  // The DTO already rejects an empty order.
  if (!event) throw new BadRequestException('Elegí al menos una entrada');

  const { buyerPercentage, neoPassPercentage } = splitServiceFee(
    event.neoPassFeePercentage,
    event.organizer.mercadoPagoFeeRate,
  );
  const percentOfTickets = (percentage: Prisma.Decimal) =>
    ticketAmount
      .mul(percentage)
      .div(100)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const serviceFee = percentOfTickets(buyerPercentage);
  const marketplaceFee = percentOfTickets(neoPassPercentage);
  // Mercado Pago rejects a $0 line (free tickets, a fee that rounds to zero).
  if (serviceFee.gt(0)) {
    mpItems.push({
      id: 'service_fee',
      title: 'Cargo por servicio',
      quantity: 1,
      unit_price: serviceFee.toNumber(),
      currency_id: CURRENCY_ID,
    });
  }

  return {
    event,
    ticketAmount,
    serviceFee,
    marketplaceFee,
    totalAmount: ticketAmount.add(serviceFee),
    orderItems,
    mpItems,
  };
}
