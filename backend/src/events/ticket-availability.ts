import { MAX_TICKETS_PER_ORDER } from '../orders/order-limits';

export type TicketAvailability = 'AVAILABLE' | 'LAST_ONES' | 'SOLD_OUT';

type TicketStock = { stock: number; sold: number; reserved: number };

// Buyers never learn how many tickets are left. They see whether a ticket
// type is running out (10 % of its stock or less, rounded up so a small stock
// still warns on its last ticket) and how many they can add to one order.
// Unpaid reservations count as taken, as they do at checkout.
export function publicAvailability({ stock, sold, reserved }: TicketStock): {
  availability: TicketAvailability;
  maxPerOrder: number;
} {
  const left = Math.max(0, stock - sold - reserved);
  let availability: TicketAvailability = 'AVAILABLE';
  if (left === 0) availability = 'SOLD_OUT';
  else if (left <= Math.ceil(stock / 10)) availability = 'LAST_ONES';
  return {
    availability,
    maxPerOrder: Math.min(left, MAX_TICKETS_PER_ORDER),
  };
}
