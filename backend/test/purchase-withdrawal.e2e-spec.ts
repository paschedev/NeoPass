import { Job } from 'bullmq';
import request from 'supertest';
import { EventPermission, Prisma, TicketType, User } from '@prisma/client';
import { PaymentsProcessor } from '../src/payments/payments.processor';
import { PaymentsService } from '../src/payments/payments.service';
import { withdrawalUntil } from '../src/tickets/withdrawal-window';
import { mercadoPagoMock } from './mocks/mercadopago';
import { authHeader } from './utils/auth';
import {
  createOrder,
  createOrganizerWithEvent,
  createUser,
} from './utils/factories';
import { createTestApp, TestApp } from './utils/test-app';
import { resetDb } from './utils/test-database';

const PRICE = 1000;
const SERVICE_FEE = 450;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type Body = { body: unknown };
const withdrawn = (res: Body) => res.body as { code: string };
const messageOf = (res: Body) => (res.body as { message: string }).message;
const totalsOf = (res: Body) =>
  (res.body as { totals: Record<string, number> }).totals;
const rowsOf = (res: Body) =>
  res.body as { operations: string[]; refundedAt: string | null }[];

type Withdrawable = {
  totalAmount: number;
  tickets: string[];
  until: string;
} | null;

type MyTicketBody = {
  id: string;
  status: string;
  withdrawable: Withdrawable;
  withdrawal: { code: string; refunded: boolean } | null;
};

describe('Arrepentimiento de una compra desde Mis entradas', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  beforeEach(() => resetDb(t.prisma));

  afterAll(() => t.close());

  const server = () => t.app.getHttpServer();

  // Notificación de MP procesada como lo hace la cola de pagos.
  function notify(
    paymentId: string,
    orderId: string,
    amount: number,
    status = 'approved',
    extra: Record<string, unknown> = {},
  ) {
    mercadoPagoMock.paymentGet.mockResolvedValueOnce({
      status,
      external_reference: orderId,
      transaction_amount: amount,
      ...extra,
    });
    return new PaymentsProcessor(t.app.get(PaymentsService)).process({
      name: 'process-payment',
      data: { paymentId },
    } as Job);
  }

  // Compra de `quantity` entradas pagada por Mercado Pago, con el cargo de
  // servicio en el total; opcionalmente por el link de un RRPP.
  async function purchase({
    quantity = 3,
    withPromoter = false,
  }: { quantity?: number; withPromoter?: boolean } = {}) {
    const created = await createOrganizerWithEvent(t.prisma, { price: PRICE });
    const { event, ticketType } = created;
    const buyer = await createUser(t.prisma, {
      name: 'Bruno Díaz',
      email: `bruno-${Date.now()}@neopass.test`,
    });
    const promoter = withPromoter
      ? await t.prisma.eventStaff.create({
          data: {
            eventId: event.id,
            userId: (await createUser(t.prisma)).id,
            role: 'PROMOTER',
            status: 'ACCEPTED',
            commissionType: 'FIXED',
            commissionValue: 100,
          },
        })
      : null;
    const pending = await createOrder(t.prisma, {
      user: buyer,
      ticketType,
      quantity,
      promoterId: promoter?.id,
    });
    const total = quantity * PRICE + SERVICE_FEE;
    const order = await t.prisma.order.update({
      where: { id: pending.id },
      data: { serviceFee: SERVICE_FEE, totalAmount: total },
    });
    await notify('pago-1', order.id, total);
    const tickets = await t.prisma.ticket.findMany({
      where: { orderId: order.id },
      orderBy: { id: 'asc' },
    });
    return { ...created, buyer, promoter, order, tickets, total };
  }

  function withdraw(user: User, ticketId: string) {
    return request(server())
      .post(`/tickets/${ticketId}/withdraw`)
      .set('Authorization', authHeader(t.app, user));
  }

  async function myTickets(user: User) {
    const res = await request(server())
      .get('/tickets/my-tickets')
      .set('Authorization', authHeader(t.app, user))
      .expect(200);
    return res.body as MyTicketBody[];
  }

  async function offers(user: User) {
    return (await myTickets(user)).map((ticket) => ticket.withdrawable);
  }

  function transfer(from: User, ticketId: string, to: User) {
    return request(server())
      .post(`/tickets/${ticketId}/transfer`)
      .set('Authorization', authHeader(t.app, from))
      .send({ targetUserId: to.id });
  }

  function mails(name: string) {
    return (
      t.queues.mail.add.mock.calls as [string, unknown, { jobId?: string }][]
    ).filter(([jobName]) => jobName === name);
  }

  async function sold(ticketType: TicketType) {
    const row = await t.prisma.ticketType.findUniqueOrThrow({
      where: { id: ticketType.id },
    });
    return row.sold;
  }

  describe('cuándo aparece el botón', () => {
    it('cada entrada de la compra ofrece el arrepentimiento con el total, las entradas y el plazo', async () => {
      const { buyer, order, event } = await purchase();
      const payment = await t.prisma.payment.findUniqueOrThrow({
        where: { orderId: order.id },
      });
      const until = withdrawalUntil(payment.createdAt, event.startDate);

      expect(await offers(buyer)).toEqual(
        Array(3).fill({
          totalAmount: 3 * PRICE + SERVICE_FEE,
          tickets: ['3 × General'],
          until: new Date(until.getTime() - 60_000).toISOString(),
        }),
      );
    });

    it('el plazo se cuenta desde la aprobación del pago: a los 9 días sigue, a los 11 ya no', async () => {
      const { buyer, order } = await purchase({ quantity: 1 });
      const approvedDaysAgo = (days: number) =>
        t.prisma.payment.update({
          where: { orderId: order.id },
          data: { createdAt: new Date(Date.now() - days * DAY_MS) },
        });

      await approvedDaysAgo(9);
      expect(await offers(buyer)).toEqual([expect.any(Object)]);

      await approvedDaysAgo(11);
      expect(await offers(buyer)).toEqual([null]);
    });

    it('con el evento a 23 horas no hay botón y el pedido se rechaza', async () => {
      const { buyer, event, tickets } = await purchase({ quantity: 1 });
      await t.prisma.event.update({
        where: { id: event.id },
        data: { startDate: new Date(Date.now() + 23 * HOUR_MS) },
      });

      expect(await offers(buyer)).toEqual([null]);
      const res = await withdraw(buyer, tickets[0].id).expect(409);
      expect(messageOf(res)).toMatch(/menos de 24 horas/);
    });

    it('una entrada transferida frena el botón en toda la compra, y vuelve si se la devuelven', async () => {
      const { buyer, tickets } = await purchase();
      const friend = await createUser(t.prisma);

      await transfer(buyer, tickets[0].id, friend).expect(201);
      expect(await offers(buyer)).toEqual([null, null]);
      expect(await offers(friend)).toEqual([null]);
      await withdraw(buyer, tickets[1].id).expect(409);

      await transfer(friend, tickets[0].id, buyer).expect(201);
      expect(await offers(buyer)).toEqual(Array(3).fill(expect.any(Object)));
    });

    it('una entrada usada frena el botón en toda la compra', async () => {
      const { buyer, tickets } = await purchase();
      await t.prisma.ticket.update({
        where: { id: tickets[0].id },
        data: { status: 'USED' },
      });

      expect(await offers(buyer)).toEqual([null, null, null]);
    });

    it.each<[string, Prisma.EventUpdateInput]>([
      ['eliminado', { deletedAt: new Date() }],
      ['cancelado', { status: 'CANCELLED' }],
      ['finalizado', { status: 'FINISHED' }],
      [
        'terminado',
        {
          startDate: new Date(Date.now() - 6 * HOUR_MS),
          endDate: new Date(Date.now() - HOUR_MS),
        },
      ],
    ])('con el evento %s no hay botón', async (_, change) => {
      const { buyer, event, tickets } = await purchase({ quantity: 1 });
      await t.prisma.event.update({ where: { id: event.id }, data: change });

      expect(await offers(buyer)).toEqual([null]);
      await withdraw(buyer, tickets[0].id).expect(409);
    });

    it('una entrada de regalo no tiene botón ni se puede pedir', async () => {
      const { event, ticketType, organizer } = await purchase({ quantity: 1 });
      const guest = await createUser(t.prisma, {
        emailVerifiedAt: new Date(),
      });
      const grant = await t.prisma.freeTicketGrant.create({
        data: {
          eventId: event.id,
          ticketTypeId: ticketType.id,
          issuedById: organizer.id,
          recipientEmail: guest.email,
          tickets: { create: { ticketTypeId: ticketType.id } },
        },
        include: { tickets: true },
      });

      expect(await offers(guest)).toEqual([null]);
      await withdraw(guest, grant.tickets[0].id).expect(404);
    });
  });

  describe('el pedido', () => {
    it('anula la compra entera: las entradas no entran, el lugar vuelve a la venta y bajan lo recaudado y la comisión del RRPP', async () => {
      const { buyer, organizer, order, tickets, ticketType, event, promoter } =
        await purchase({ withPromoter: true });
      expect(await sold(ticketType)).toBe(3);
      expect(
        (
          await t.prisma.eventStaff.findUniqueOrThrow({
            where: { id: promoter!.id },
          })
        ).totalEarned,
      ).toEqual(new Prisma.Decimal(300));

      const res = await withdraw(buyer, tickets[1].id).expect(201);

      expect(withdrawn(res).code).toMatch(/^ARR-[A-HJ-NP-Z2-9]{6}$/);
      expect(
        await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
      ).toMatchObject({ status: 'CANCELLED' });
      expect(
        (await t.prisma.ticket.findMany({ where: { orderId: order.id } })).map(
          (ticket) => ticket.status,
        ),
      ).toEqual(['REFUNDED', 'REFUNDED', 'REFUNDED']);
      expect(
        await t.prisma.payment.findUniqueOrThrow({
          where: { orderId: order.id },
        }),
      ).toMatchObject({ status: 'APPROVED' });
      expect(
        await t.prisma.purchaseWithdrawal.findUniqueOrThrow({
          where: { orderId: order.id },
        }),
      ).toMatchObject({
        code: withdrawn(res).code,
        userId: buyer.id,
        amount: new Prisma.Decimal(3 * PRICE + SERVICE_FEE),
        refundedAt: null,
      });
      expect(await sold(ticketType)).toBe(0);
      expect(
        (
          await t.prisma.eventStaff.findUniqueOrThrow({
            where: { id: promoter!.id },
          })
        ).totalEarned,
      ).toEqual(new Prisma.Decimal(0));

      for (const ticket of tickets) {
        const scan = await request(server())
          .post('/tickets/check-in')
          .set('Authorization', authHeader(t.app, organizer))
          .send({ qrCode: ticket.qrCode })
          .expect(201);
        expect(scan.body).toMatchObject({ status: 'INVALID' });
      }

      const sales = await request(server())
        .get(`/events/organizer/${event.id}/sales`)
        .set('Authorization', authHeader(t.app, organizer))
        .expect(200);
      expect(totalsOf(sales)).toMatchObject({
        revenue: 0,
        sold: 0,
        refundedOrders: 1,
      });
    });

    it('después, cada entrada muestra el código del arrepentimiento y ya no ofrece el botón', async () => {
      const { buyer, tickets } = await purchase();
      const body = withdrawn(await withdraw(buyer, tickets[0].id).expect(201));

      expect(await myTickets(buyer)).toEqual(
        Array(3).fill(
          expect.objectContaining({
            status: 'REFUNDED',
            withdrawable: null,
            withdrawal: { code: body.code, refunded: false },
          }),
        ),
      );
    });

    it('manda el código al comprador y avisa al organizador por mail y en la app', async () => {
      const { buyer, organizer, order, tickets, event } = await purchase();

      const body = withdrawn(await withdraw(buyer, tickets[0].id).expect(201));
      const withdrawal = await t.prisma.purchaseWithdrawal.findUniqueOrThrow({
        where: { orderId: order.id },
      });

      const forMail = {
        code: body.code,
        amount: 3 * PRICE + SERVICE_FEE,
        eventName: event.title,
        tickets: ['3 × General'],
      };
      expect(mails('send-withdrawal-receipt')).toEqual([
        [
          'send-withdrawal-receipt',
          {
            to: buyer.email,
            name: buyer.name,
            organizerName: organizer.name,
            withdrawal: forMail,
          },
          expect.objectContaining({
            jobId: `withdrawal-receipt-${withdrawal.id}`,
          }),
        ],
      ]);
      expect(mails('send-withdrawal-notice')).toEqual([
        [
          'send-withdrawal-notice',
          {
            to: organizer.email,
            name: organizer.name,
            buyer: { name: buyer.name, email: buyer.email },
            operations: ['pago-1'],
            eventId: event.id,
            withdrawal: forMail,
          },
          expect.objectContaining({
            jobId: `withdrawal-notice-${withdrawal.id}`,
          }),
        ],
      ]);

      const notices = await t.prisma.notification.findMany({
        where: {
          userId: organizer.id,
          title: { startsWith: 'Arrepentimiento' },
        },
      });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        eventId: event.id,
        actionUrl: `/panel/eventos/${event.id}`,
      });
      for (const part of [
        buyer.name,
        buyer.email,
        body.code,
        '$3.450',
        'N.° pago-1',
        'devolución total desde Mercado Pago dentro de los 5 días',
      ]) {
        expect(notices[0].message).toContain(part);
      }
    });

    it('dos pedidos a la vez anulan una sola vez, con un código y un mail', async () => {
      const { buyer, tickets, ticketType } = await purchase();

      const responses = await Promise.all([
        withdraw(buyer, tickets[0].id),
        withdraw(buyer, tickets[2].id),
      ]);

      expect(responses.map((res) => res.status).sort()).toEqual([201, 409]);
      const rejected = responses.find((res) => res.status === 409)!;
      const accepted = responses.find((res) => res.status === 201)!;
      expect(messageOf(rejected)).toContain(withdrawn(accepted).code);
      expect(await t.prisma.purchaseWithdrawal.count()).toBe(1);
      expect(mails('send-withdrawal-receipt')).toHaveLength(1);
      expect(mails('send-withdrawal-notice')).toHaveLength(1);
      expect(await sold(ticketType)).toBe(0);
    });

    it('un segundo pedido después del primero responde que ya se pidió', async () => {
      const { buyer, tickets } = await purchase();
      const body = withdrawn(await withdraw(buyer, tickets[0].id).expect(201));

      const again = await withdraw(buyer, tickets[0].id).expect(409);

      expect(messageOf(again)).toBe(
        `Ya pediste el arrepentimiento de esta compra (código ${body.code}).`,
      );
    });

    it('la compra de otra persona responde 404, aunque se tenga una de sus entradas', async () => {
      const { buyer, tickets, order } = await purchase();
      const stranger = await createUser(t.prisma);

      await withdraw(stranger, tickets[0].id).expect(404);
      await transfer(buyer, tickets[0].id, stranger).expect(201);
      await withdraw(stranger, tickets[0].id).expect(404);
      await withdraw(buyer, '00000000-0000-4000-8000-000000000000').expect(404);

      expect(
        await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
      ).toMatchObject({ status: 'PAID' });
    });

    it('arrepentimiento y transferencia a la vez: gana uno solo', async () => {
      const { buyer, tickets, order } = await purchase();
      const friend = await createUser(t.prisma);

      const [withdrawn, transferred] = await Promise.all([
        withdraw(buyer, tickets[0].id),
        transfer(buyer, tickets[1].id, friend),
      ]);

      const order2 = await t.prisma.order.findUniqueOrThrow({
        where: { id: order.id },
      });
      const moved = await t.prisma.ticket.findUniqueOrThrow({
        where: { id: tickets[1].id },
      });
      if (withdrawn.status === 201) {
        expect(transferred.status).toBe(409);
        expect(order2.status).toBe('CANCELLED');
        expect(moved).toMatchObject({ status: 'REFUNDED', userId: buyer.id });
      } else {
        expect(withdrawn.status).toBe(409);
        expect(transferred.status).toBe(201);
        expect(order2.status).toBe('PAID');
        expect(moved).toMatchObject({ status: 'VALID', userId: friend.id });
        expect(await t.prisma.purchaseWithdrawal.count()).toBe(0);
      }
    });
  });

  describe('la devolución en Mercado Pago', () => {
    it('la devolución total marca el pago y la fecha sin descontar nada dos veces', async () => {
      const { buyer, order, tickets, ticketType, promoter, organizer, total } =
        await purchase({ withPromoter: true });
      await t.prisma.user.update({
        where: { id: organizer.id },
        data: { mercadoPagoFeeBalance: 50 },
      });
      await withdraw(buyer, tickets[0].id).expect(201);
      const balance = (
        await t.prisma.user.findUniqueOrThrow({ where: { id: organizer.id } })
      ).mercadoPagoFeeBalance;

      await notify('pago-1', order.id, total, 'refunded');
      await notify('pago-1', order.id, total, 'refunded');

      expect(
        await t.prisma.payment.findUniqueOrThrow({
          where: { orderId: order.id },
        }),
      ).toMatchObject({ status: 'REFUNDED' });
      const withdrawal = await t.prisma.purchaseWithdrawal.findUniqueOrThrow({
        where: { orderId: order.id },
      });
      expect(withdrawal.refundedAt).toBeInstanceOf(Date);
      expect(await sold(ticketType)).toBe(0);
      expect(
        (
          await t.prisma.eventStaff.findUniqueOrThrow({
            where: { id: promoter!.id },
          })
        ).totalEarned,
      ).toEqual(new Prisma.Decimal(0));
      expect(
        (await t.prisma.user.findUniqueOrThrow({ where: { id: organizer.id } }))
          .mercadoPagoFeeBalance,
      ).toEqual(balance);
      expect(await myTickets(buyer)).toEqual(
        Array(3).fill(
          expect.objectContaining({
            withdrawal: { code: withdrawal.code, refunded: true },
          }),
        ),
      );
    });

    it('una devolución parcial o el mismo pago aprobado otra vez no cambian nada ni se avisan como pago duplicado', async () => {
      const { buyer, order, tickets, organizer, total } = await purchase();
      await withdraw(buyer, tickets[0].id).expect(201);
      const ticketsMails = mails('send-tickets').length;

      await notify('pago-1', order.id, total, 'approved', {
        status_detail: 'partially_refunded',
      });

      expect(
        await t.prisma.payment.findUniqueOrThrow({
          where: { orderId: order.id },
        }),
      ).toMatchObject({ status: 'APPROVED' });
      expect(
        await t.prisma.purchaseWithdrawal.findUniqueOrThrow({
          where: { orderId: order.id },
        }),
      ).toMatchObject({ refundedAt: null });
      expect(
        await t.prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
      ).toMatchObject({ status: 'CANCELLED' });
      expect(mails('send-tickets')).toHaveLength(ticketsMails);
      expect(
        await t.prisma.notification.count({
          where: { userId: organizer.id, title: 'Pago duplicado' },
        }),
      ).toBe(0);
    });

    it('en un pago combinado la devolución queda registrada cuando se devolvieron todas las partes', async () => {
      const { event, ticketType } = await createOrganizerWithEvent(t.prisma, {
        price: PRICE,
      });
      const buyer = await createUser(t.prisma);
      const order = await createOrder(t.prisma, {
        user: buyer,
        ticketType,
        quantity: 2,
      });
      await notify('parte-1', order.id, 1500);
      await notify('parte-2', order.id, 500);
      const [ticket] = await t.prisma.ticket.findMany({
        where: { orderId: order.id },
      });
      await withdraw(buyer, ticket.id).expect(201);
      const owner = await t.prisma.user.findUniqueOrThrow({
        where: { id: event.organizerId },
      });

      const list = await request(server())
        .get(`/events/organizer/${event.id}/withdrawals`)
        .set('Authorization', authHeader(t.app, owner))
        .expect(200);
      expect(rowsOf(list)[0].operations).toEqual(['parte-1', 'parte-2']);

      await notify('parte-1', order.id, 1500, 'refunded');
      expect(
        await t.prisma.purchaseWithdrawal.findUniqueOrThrow({
          where: { orderId: order.id },
        }),
      ).toMatchObject({ refundedAt: null });

      await notify('parte-2', order.id, 500, 'refunded');
      expect(
        (
          await t.prisma.purchaseWithdrawal.findUniqueOrThrow({
            where: { orderId: order.id },
          })
        ).refundedAt,
      ).toBeInstanceOf(Date);
      expect(await sold(ticketType)).toBe(0);
    });
  });

  describe('la lista del panel', () => {
    function list(user: User, eventId: string) {
      return request(server())
        .get(`/events/organizer/${eventId}/withdrawals`)
        .set('Authorization', authHeader(t.app, user));
    }

    async function coOrganizer(
      eventId: string,
      permissions: EventPermission[],
    ) {
      const member = await createUser(t.prisma);
      await t.prisma.eventStaff.create({
        data: {
          eventId,
          userId: member.id,
          role: 'MANAGER',
          status: 'ACCEPTED',
          permissions,
        },
      });
      return member;
    }

    it('muestra comprador, monto, código, operaciones y si Mercado Pago ya devolvió', async () => {
      const { buyer, organizer, order, tickets, event, total } =
        await purchase();
      const body = withdrawn(await withdraw(buyer, tickets[0].id).expect(201));

      const before = await list(organizer, event.id).expect(200);
      expect(before.body).toEqual([
        {
          id: expect.any(String) as string,
          code: body.code,
          amount: total,
          createdAt: expect.any(String) as string,
          refundedAt: null,
          buyer: { name: buyer.name, email: buyer.email },
          tickets: 3,
          operations: ['pago-1'],
        },
      ]);

      await notify('pago-1', order.id, total, 'refunded');
      const after = await list(organizer, event.id).expect(200);
      expect(rowsOf(after)[0].refundedAt).toEqual(expect.any(String));

      const sales = await request(server())
        .get(`/events/organizer/${event.id}/sales`)
        .set('Authorization', authHeader(t.app, organizer))
        .expect(200);
      expect(totalsOf(sales).refundedOrders).toBe(1);
    });

    it('tiene los permisos de la vista de ventas', async () => {
      const { buyer, tickets, event } = await purchase();
      await withdraw(buyer, tickets[0].id).expect(201);

      await list(await coOrganizer(event.id, ['VIEW_SALES']), event.id).expect(
        200,
      );
      await list(await coOrganizer(event.id, ['EDIT_EVENT']), event.id).expect(
        403,
      );
      await list(buyer, event.id).expect(404);
    });
  });
});
