import { Prisma } from '@prisma/client';

// What paying an order does to the rows other sales also update, and how a
// refund or a withdrawal undoes it. They run inside the transaction that
// moves the order, after the order's own rows, and lock the shared rows in
// the same order as a checkout: the organizer, then the ticket types by id,
// then the promoter.

// The organizer's balance with NeoPass after one of their sales is paid
// (adds its deviation, drops what it collected) or refunded (undoes both,
// assuming Mercado Pago returns the marketplace_fee: VER-08). Never below
// zero: a deviation in the organizer's favor lowers a debt, it never leaves
// them credit. Returns the organizer's release term, read with their row
// already locked.
export async function moveFeeBalance(
  tx: Prisma.TransactionClient,
  orderId: string,
  change: 'pay' | 'refund',
) {
  const sign = change === 'pay' ? 1 : -1;
  const [organizer] = await tx.$queryRaw<{ releaseDays: number | null }[]>`
    UPDATE "User" u
    SET "mercadoPagoFeeBalance" = GREATEST(0, u."mercadoPagoFeeBalance"
      + ${sign} * (COALESCE(o."feeDeviation", 0) - o."feeAdjustment"))
    FROM "Order" o
    JOIN "OrderItem" oi ON oi."orderId" = o.id
    JOIN "TicketType" tt ON tt.id = oi."ticketTypeId"
    JOIN "Event" e ON e.id = tt."eventId"
    WHERE o.id = ${orderId} AND u.id = e."organizerId"
    RETURNING u."mercadoPagoReleaseDays" AS "releaseDays"`;
  return organizer?.releaseDays ?? null;
}

// Undoes the sale of an order that was paid and is now cancelled: the
// organizer's balance goes back, its tickets go back on sale and the promoter
// loses the commission fixed on it when it was paid.
export async function reverseOrderSale(
  tx: Prisma.TransactionClient,
  orderId: string,
) {
  await moveFeeBalance(tx, orderId, 'refund');
  const items = await tx.orderItem.findMany({
    where: { orderId },
    orderBy: { ticketTypeId: 'asc' },
  });
  for (const item of items) {
    await tx.ticketType.update({
      where: { id: item.ticketTypeId },
      data: { sold: { decrement: item.quantity } },
    });
  }
  const { promoterId, promoterCommission } = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { promoterId: true, promoterCommission: true },
  });
  if (promoterId && promoterCommission) {
    await tx.eventStaff.update({
      where: { id: promoterId },
      data: { totalEarned: { decrement: promoterCommission } },
    });
  }
}
