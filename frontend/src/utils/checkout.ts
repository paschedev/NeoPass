// Mismo tope que valida el backend (CreateOrderDto).
export const MAX_TICKETS_PER_ORDER = 10;

export type Cart = Record<string, number>;

interface PricedTicketType {
  id: string;
  price: number | string;
}

const toCents = (amount: number | string) => Math.round(Number(amount) * 100);

const countTickets = (cart: Cart) =>
  Object.values(cart).reduce((sum, quantity) => sum + quantity, 0);

// Desglose que ve el comprador antes de pagar. El cargo se calcula como en
// el backend: subtotal × el porcentaje que paga el comprador (el evento lo
// informa ya calculado con la tasa de Mercado Pago del organizador),
// redondeado a centavos (mitad hacia arriba). Todo en centavos enteros para
// no arrastrar errores de float.
export function calculateCheckoutTotals(
  ticketTypes: PricedTicketType[],
  cart: Cart,
  buyerFeePercentage: number | string,
) {
  const subtotalCents = ticketTypes.reduce(
    (sum, type) => sum + (cart[type.id] ?? 0) * toCents(type.price),
    0,
  );
  const feeBasisPoints = Math.round(Number(buyerFeePercentage) * 100);
  const feeCents = Math.round((subtotalCents * feeBasisPoints) / 10_000);
  return {
    tickets: countTickets(cart),
    subtotal: subtotalCents / 100,
    serviceFee: feeCents / 100,
    total: (subtotalCents + feeCents) / 100,
  };
}

// Cambia la cantidad de un tipo sin bajar de 0, sin pasar de las que entran
// de ese tipo (maxPerOrder de la API: lo que queda, con el tope por orden) y
// sin superar el máximo por orden entre todos los tipos. Si no se puede,
// devuelve el mismo carrito.
export function updateCart(
  cart: Cart,
  ticketTypeId: string,
  delta: number,
  maxPerOrder: number,
): Cart {
  const next = (cart[ticketTypeId] ?? 0) + delta;
  if (next < 0 || next > maxPerOrder) return cart;
  if (countTickets(cart) + delta > MAX_TICKETS_PER_ORDER) return cart;

  const updated = { ...cart };
  if (next === 0) delete updated[ticketTypeId];
  else updated[ticketTypeId] = next;
  return updated;
}
