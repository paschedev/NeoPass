import type { BatchSaleStatus } from '@/utils/batches';
import type { EventAccess, EventPermission } from '@/utils/co-organizers';

// Respuesta de GET /events/organizer/:id (lo que usa el detalle): el evento y
// lo que puede hacer con él quien está en sesión.
export interface TeamEvent {
  id: string;
  organizerId: string;
  title: string;
  status: string;
  startDate: string;
  endDate: string;
  deletedAt: string | null;
  venueName: string | null;
  venueAddress: string | null;
  ticketBatches: {
    id: string;
    name: string;
    ticketTypes: { id: string; name: string }[];
  }[];
  access: EventAccess;
}

// Respuesta de GET /events/organizer/:id/co-organizers.
export interface CoOrganizer {
  id: string;
  status: string;
  name: string;
  email: string;
  permissions: EventPermission[];
  freeTicketLimit: number | null;
  freeTicketTypes: string[];
}

// Respuesta de GET /events/organizer/:id/activity.
export interface ActivityPage {
  items: {
    id: string;
    type: string;
    summary: string;
    actor: { name: string };
    createdAt: string;
  }[];
  total: number;
  page: number;
  limit: number;
}

// Respuesta de GET /events/organizer/:id/sales.
export interface EventSales {
  event: {
    id: string;
    title: string;
    status: string;
    startDate: string;
    endDate: string;
    venueName: string | null;
    venueAddress: string | null;
  };
  totals: {
    revenue: number;
    sold: number;
    reserved: number;
    capacity: number;
    checkedIn: number;
    refundedOrders: number;
    // Lo que NeoPass descontó de las ventas pagadas por la comisión de
    // Mercado Pago que el organizador no absorbió. En pesos.
    feeAdjustment: number;
  };
  batches: {
    id: string;
    name: string;
    saleStatus: BatchSaleStatus;
    ticketTypes: {
      id: string;
      name: string;
      price: number;
      stock: number;
      sold: number;
      reserved: number;
      available: number;
      revenue: number;
    }[];
  }[];
}

// Respuesta de GET /events/organizer/:id/promoters.
export interface EventPromoter {
  id: string;
  status: string;
  name: string;
  email: string;
  commissionType: string | null;
  commissionValue: number | null;
  ticketsSold: number;
  salesAmount: number;
  totalEarned: number;
  totalPaid: number;
  balance: number;
  payments: { amount: number; note: string | null; createdAt: string }[];
}

// Respuesta de GET /events/organizer/:id/withdrawals: quien se arrepintió de
// una compra, cuánto hay que devolverle y si Mercado Pago ya lo registró.
export interface PurchaseWithdrawal {
  id: string;
  code: string;
  amount: number;
  createdAt: string;
  refundedAt: string | null;
  buyer: { name: string; email: string };
  tickets: number;
  // Números de operación de Mercado Pago (uno por medio de pago).
  operations: string[];
}
