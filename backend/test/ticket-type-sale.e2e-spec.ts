import { EventPermission } from '@prisma/client';
import request from 'supertest';
import { mercadoPagoMock } from './mocks/mercadopago';
import { authHeader } from './utils/auth';
import {
  createOrder,
  createOrganizerWithEvent,
  createTicket,
  createUser,
} from './utils/factories';
import { mockTurnstile } from './utils/network';
import { createTestApp, TestApp } from './utils/test-app';
import { resetDb } from './utils/test-database';

const HOUR_MS = 60 * 60 * 1000;

const fromNow = (ms: number) => new Date(Date.now() + ms);

type User = Parameters<typeof authHeader>[1];
type PublicEvent = {
  ticketBatches: { name: string; ticketTypes: Record<string, unknown>[] }[];
};

// El caso de Zanna: en "Tanda 2" se vende General y la VIP ya vendió 8.
describe('Quitar una entrada de la venta', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  beforeEach(async () => {
    await resetDb(t.prisma);
    mockTurnstile(true);
    mercadoPagoMock.preferenceCreate.mockResolvedValue({
      init_point: 'https://mercadopago.test/checkout',
    });
  });

  afterAll(() => t.close());

  async function tanda2({ vipStock = 10 } = {}) {
    const created = await createOrganizerWithEvent(t.prisma);
    await t.prisma.ticketBatch.update({
      where: { id: created.batch.id },
      data: { name: 'Tanda 2' },
    });
    const vip = await t.prisma.ticketType.create({
      data: {
        eventId: created.event.id,
        batchId: created.batch.id,
        name: 'VIP',
        price: 40000,
        stock: vipStock,
      },
    });
    const buyer = await createUser(t.prisma);
    const order = await createOrder(t.prisma, {
      user: buyer,
      ticketType: vip,
      quantity: 8,
      status: 'PAID',
    });
    const ticket = await createTicket(t.prisma, { order, ticketType: vip });
    return { ...created, general: created.ticketType, vip, ticket };
  }

  function removeFromSale(user: User, eventId: string, ticketTypeId: string) {
    return request(t.app.getHttpServer())
      .delete(`/events/${eventId}/ticket-types/${ticketTypeId}/sale`)
      .set('Authorization', authHeader(t.app, user));
  }

  async function checkoutStatus(ticketTypeId: string) {
    mockTurnstile(true);
    const buyer = await createUser(t.prisma);
    const res = await request(t.app.getHttpServer())
      .post('/orders/checkout')
      .set('Authorization', authHeader(t.app, buyer))
      .send({
        captchaToken: 'captcha-de-prueba',
        items: [{ ticketTypeId, quantity: 1 }],
      });
    return res.status;
  }

  async function publicEvent(eventId: string) {
    const res = await request(t.app.getHttpServer())
      .get(`/events/${eventId}`)
      .expect(200);
    return res.body as PublicEvent;
  }

  async function publicTypeNames(eventId: string) {
    const { ticketBatches } = await publicEvent(eventId);
    return ticketBatches.map(({ name, ticketTypes }) => ({
      name,
      types: ticketTypes.map((type) => type.name),
    }));
  }

  function savedType(id: string) {
    return t.prisma.ticketType.findUniqueOrThrow({ where: { id } });
  }

  function activity(eventId: string) {
    return t.prisma.eventActivity.findMany({
      where: { eventId },
      select: { type: true, summary: true },
    });
  }

  it('la VIP deja de verse, General sigue a la venta y queda en el historial', async () => {
    const s = await tanda2();
    const before = Date.now();

    const res = await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(
      200,
    );

    expect(res.body).toEqual({
      id: s.vip.id,
      removedFromSaleAt: expect.any(String) as string,
    });
    const { removedFromSaleAt } = await savedType(s.vip.id);
    expect(removedFromSaleAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(removedFromSaleAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await publicTypeNames(s.event.id)).toEqual([
      { name: 'Tanda 2', types: ['General'] },
    ]);
    expect(await activity(s.event.id)).toEqual([
      {
        type: 'BATCH_SALE_CHANGED',
        summary: 'Quitó "VIP" de la venta en "Tanda 2".',
      },
    ]);
  });

  it('la página pública no muestra cuándo se quitó una entrada', async () => {
    const s = await tanda2();
    await removeFromSale(s.organizer, s.event.id, s.general.id).expect(200);

    const { ticketBatches } = await publicEvent(s.event.id);

    expect(Object.keys(ticketBatches[0].ticketTypes[0]).sort()).toEqual([
      'availability',
      'id',
      'maxPerOrder',
      'name',
      'price',
    ]);
  });

  it('comprar la VIP quitada se rechaza (página abierta de antes) y General se sigue comprando', async () => {
    const s = await tanda2();
    await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(200);

    expect(await checkoutStatus(s.vip.id)).toBe(409);
    expect(await checkoutStatus(s.general.id)).toBe(201);
  });

  it('las VIP vendidas siguen valiendo y no cambia su stock', async () => {
    const s = await tanda2();

    await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(200);

    const ticket = await t.prisma.ticket.findUniqueOrThrow({
      where: { id: s.ticket.id },
    });
    expect(ticket.status).toBe('VALID');
    const vip = await savedType(s.vip.id);
    expect({ stock: vip.stock, sold: vip.sold }).toEqual({
      stock: 10,
      sold: 8,
    });
  });

  it('se pueden seguir mandando QR free de la entrada quitada', async () => {
    const s = await tanda2();
    await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(200);

    await request(t.app.getHttpServer())
      .post(`/events/organizer/${s.event.id}/free-tickets`)
      .set('Authorization', authHeader(t.app, s.organizer))
      .send({
        ticketTypeId: s.vip.id,
        quantity: 2,
        email: 'invitada@example.com',
      })
      .expect(201);
  });

  it('con el evento en curso también se puede', async () => {
    const s = await tanda2();
    await t.prisma.event.update({
      where: { id: s.event.id },
      data: { startDate: fromNow(-HOUR_MS), endDate: fromNow(3 * HOUR_MS) },
    });

    await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(200);
    expect(await checkoutStatus(s.vip.id)).toBe(409);
  });

  it('una tanda con todas sus entradas quitadas deja de verse en la página', async () => {
    const s = await tanda2();

    await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(200);
    await removeFromSale(s.organizer, s.event.id, s.general.id).expect(200);

    expect(await publicTypeNames(s.event.id)).toEqual([]);
  });

  it('si dos pedidos llegan a la vez, la quita una sola vez', async () => {
    const s = await tanda2();

    const statuses = await Promise.all([
      removeFromSale(s.organizer, s.event.id, s.vip.id),
      removeFromSale(s.organizer, s.event.id, s.vip.id),
    ]).then((responses) => responses.map(({ status }) => status).sort());

    expect(statuses).toEqual([200, 409]);
    expect(await activity(s.event.id)).toHaveLength(1);
  });

  describe('guardar el formulario del evento', () => {
    function putEvent(user: User, eventId: string, body: object) {
      return request(t.app.getHttpServer())
        .put(`/events/${eventId}`)
        .set('Authorization', authHeader(t.app, user))
        .send(body);
    }

    async function removedVip() {
      const s = await tanda2();
      await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(200);
      const body = (vip: Record<string, unknown> = {}) => ({
        batches: [
          {
            id: s.batch.id,
            name: 'Tanda 2',
            isVisible: true,
            ticketTypes: [
              { id: s.general.id, name: 'General', price: 1000, stock: 100 },
              { id: s.vip.id, name: 'VIP', price: 40000, stock: 10, ...vip },
            ],
          },
        ],
      });
      return { ...s, body };
    }

    it('con la VIP quitada sin cambios se guarda, y sigue quitada', async () => {
      const s = await removedVip();

      await putEvent(s.organizer, s.event.id, s.body()).expect(200);

      expect((await savedType(s.vip.id)).removedFromSaleAt).not.toBeNull();
    });

    it.each([
      ['el precio', { price: 45000 }],
      ['el stock', { stock: 12 }],
      ['el nombre', { name: 'VIP Gold' }],
    ])('cambiarle %s a la VIP quitada se rechaza', async (_, change) => {
      const s = await removedVip();

      const res = await putEvent(
        s.organizer,
        s.event.id,
        s.body(change),
      ).expect(409);

      expect(res.body).toMatchObject({
        message: '"VIP" ya no está a la venta: no se puede editar',
      });
      const vip = await savedType(s.vip.id);
      expect({
        name: vip.name,
        price: Number(vip.price),
        stock: vip.stock,
      }).toEqual({ name: 'VIP', price: 40000, stock: 10 });
    });
  });

  describe('lo que no se puede', () => {
    it('quitarla dos veces', async () => {
      const s = await tanda2();
      await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(200);

      const res = await removeFromSale(
        s.organizer,
        s.event.id,
        s.vip.id,
      ).expect(409);

      expect(res.body).toMatchObject({
        message: 'Esa entrada ya no está a la venta',
      });
    });

    it('con el evento terminado', async () => {
      const s = await tanda2();
      await t.prisma.event.update({
        where: { id: s.event.id },
        data: { startDate: fromNow(-6 * HOUR_MS), endDate: fromNow(-HOUR_MS) },
      });

      await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(409);
      expect((await savedType(s.vip.id)).removedFromSaleAt).toBeNull();
    });

    it('con el evento cancelado', async () => {
      const s = await tanda2();
      await t.prisma.event.update({
        where: { id: s.event.id },
        data: { status: 'CANCELLED' },
      });

      await removeFromSale(s.organizer, s.event.id, s.vip.id).expect(409);
    });
  });

  describe('permisos', () => {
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

    it('un co-organizador con permiso de tandas puede', async () => {
      const s = await tanda2();
      const member = await coOrganizer(s.event.id, ['MANAGE_BATCHES']);

      await removeFromSale(member, s.event.id, s.vip.id).expect(200);
    });

    it('un co-organizador sin permiso de tandas no puede', async () => {
      const s = await tanda2();
      const member = await coOrganizer(s.event.id, [
        'EDIT_EVENT',
        'VIEW_SALES',
      ]);

      await removeFromSale(member, s.event.id, s.vip.id).expect(403);
      expect((await savedType(s.vip.id)).removedFromSaleAt).toBeNull();
    });

    it('para otro organizador el evento no existe', async () => {
      const s = await tanda2();
      const other = await createOrganizerWithEvent(t.prisma);

      await removeFromSale(other.organizer, s.event.id, s.vip.id).expect(404);
    });

    it('un organizador no puede quitar la entrada de otro pasando su propio evento', async () => {
      const s = await tanda2();
      const other = await createOrganizerWithEvent(t.prisma);

      const res = await removeFromSale(
        other.organizer,
        other.event.id,
        s.vip.id,
      ).expect(404);

      expect(res.body).toMatchObject({ message: 'Entrada no encontrada' });
      expect((await savedType(s.vip.id)).removedFromSaleAt).toBeNull();
    });

    it('para un comprador el evento no existe', async () => {
      const s = await tanda2();
      const buyer = await createUser(t.prisma);

      await removeFromSale(buyer, s.event.id, s.vip.id).expect(404);
    });

    it('sin sesión no se puede', async () => {
      const s = await tanda2();

      await request(t.app.getHttpServer())
        .delete(`/events/${s.event.id}/ticket-types/${s.vip.id}/sale`)
        .expect(401);
    });

    it('un id mal formado responde que no la encontró', async () => {
      const s = await tanda2();

      await removeFromSale(s.organizer, s.event.id, 'no-es-un-id').expect(404);
    });
  });
});
