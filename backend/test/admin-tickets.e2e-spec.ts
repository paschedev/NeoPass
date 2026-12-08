import { TicketStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { authHeader } from './utils/auth';
import {
  createOrder,
  createOrganizerWithEvent,
  createTicket,
  createUser,
} from './utils/factories';
import { createTestApp, TestApp } from './utils/test-app';
import { resetDb } from './utils/test-database';

type User = Parameters<typeof authHeader>[1];

const HOUR_MS = 60 * 60 * 1000;
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const RESENDS_PER_HOUR = 10;
const ADMIN_PASSWORD = 'clave-del-admin';
const REASON = 'Reventa no autorizada';
const REASON_AND_PASSWORD = { reason: REASON, password: ADMIN_PASSWORD };

type AdminTicket = {
  id: string;
  code: string;
  status: TicketStatus;
  usedAt: string | null;
  event: {
    id: string;
    title: string;
    status: string;
    startDate: string;
    endDate: string;
    deletedAt: string | null;
  };
  ticketType: { name: string; batchName: string | null };
  owner: { name: string | null; email: string } | null;
  ownerHasAccount: boolean;
  buyer: { name: string; email: string } | null;
  origin:
    | {
        type: 'PURCHASE';
        purchasedAt: string;
        total: number;
        promoterName: string | null;
      }
    | {
        type: 'FREE';
        sentBy: string;
        validUntil: string | null;
        cancelledByOrganizer: boolean;
      };
  cancelledByNeoPass: { at: string; reason: string } | null;
};

type TicketsPage = {
  items: AdminTicket[];
  total: number;
  page: number;
  limit: number;
};

type MailCall = [
  string,
  {
    to: string;
    name: string | null;
    validUntil?: string | null;
    tickets: { id: string; qrCode: string; ticketTypeName: string }[];
  },
  { jobId?: string },
];

function hoursFromNow(hours: number) {
  return new Date(Date.now() + hours * HOUR_MS);
}

describe('Panel ADMIN: tickets', () => {
  let t: TestApp;
  // Each resend comes from its own IP unless the test says otherwise: the
  // limit counts per IP across the whole file.
  let ipCount = 0;

  beforeAll(async () => {
    t = await createTestApp();
  });

  beforeEach(() => resetDb(t.prisma));

  afterAll(() => t.close());

  const http = () => request(t.app.getHttpServer());
  const createAdmin = async () =>
    createUser(t.prisma, {
      role: 'ADMIN',
      name: 'Cuenta ADMIN',
      passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 4),
    });

  function list(user: User | null, query: Record<string, string> = {}) {
    const req = http().get('/admin/tickets').query(query);
    return user ? req.set('Authorization', authHeader(t.app, user)) : req;
  }

  function resend(
    user: User | null,
    ticketId: string,
    ip = `10.1.0.${++ipCount}`,
    body: object = {},
  ) {
    const req = http()
      .post(`/admin/tickets/${ticketId}/resend`)
      .set('X-Forwarded-For', ip)
      .send(body);
    return user ? req.set('Authorization', authHeader(t.app, user)) : req;
  }

  function action(
    user: User | null,
    ticketId: string,
    name: 'cancel' | 'reactivate',
    body: object = {},
  ) {
    const req = http()
      .post(`/admin/tickets/${ticketId}/${name}`)
      .set('X-Forwarded-For', `10.3.0.${++ipCount}`)
      .send(body);
    return user ? req.set('Authorization', authHeader(t.app, user)) : req;
  }

  const cancel = (user: User | null, ticketId: string, body?: object) =>
    action(user, ticketId, 'cancel', body ?? REASON_AND_PASSWORD);

  // What the door says about a QR, scanned by the event's organizer.
  async function scan(organizer: User, qrCode: string) {
    const res = await http()
      .post('/tickets/check-in')
      .set('Authorization', authHeader(t.app, organizer))
      .send({ qrCode });
    return (res.body as { status: string }).status;
  }

  async function ticketNow(id: string) {
    return t.prisma.ticket.findUniqueOrThrow({ where: { id } });
  }

  async function noticesOf(userId: string) {
    return t.prisma.notification.findMany({
      where: { userId },
      select: { title: true, message: true },
    });
  }

  // Doors open: a valid ticket gets in.
  async function openDoors(eventId: string) {
    await t.prisma.event.update({
      where: { id: eventId },
      data: { startDate: hoursFromNow(-1), endDate: hoursFromNow(5) },
    });
  }

  function mailCalls() {
    return t.queues.mail.add.mock.calls as MailCall[];
  }

  // A ticket bought by Compradora, by default still hers.
  async function purchasedTicket({
    transferred = false,
    viaPromoter = false,
  } = {}) {
    const created = await createOrganizerWithEvent(t.prisma);
    const buyer = await createUser(t.prisma, {
      name: 'Compradora',
      email: 'compradora@example.com',
    });
    const owner = transferred
      ? await createUser(t.prisma, {
          name: 'Nueva dueña',
          email: 'nueva-duena@example.com',
        })
      : buyer;
    const promoter = viaPromoter
      ? await t.prisma.eventStaff.create({
          data: {
            eventId: created.event.id,
            userId: (await createUser(t.prisma, { name: 'RRPP Lucía' })).id,
            role: 'PROMOTER',
            status: 'ACCEPTED',
          },
        })
      : null;
    const order = await createOrder(t.prisma, {
      user: buyer,
      ticketType: created.ticketType,
      status: 'PAID',
      promoterId: promoter?.id,
    });
    const ticket = await createTicket(t.prisma, {
      order,
      ticketType: created.ticketType,
      ownerId: owner.id,
    });
    return { ...created, buyer, owner, order, ticket };
  }

  // A free ticket the organizer sent to Invitada, valid until 01:00.
  async function freeTicket() {
    const created = await createOrganizerWithEvent(t.prisma);
    const validUntil = hoursFromNow(24 * 7 + 2);
    const grant = await t.prisma.freeTicketGrant.create({
      data: {
        recipientEmail: 'invitada@example.com',
        recipientName: 'Invitada',
        validUntil,
        eventId: created.event.id,
        ticketTypeId: created.ticketType.id,
        issuedById: created.organizer.id,
        tickets: {
          create: [{ ticketTypeId: created.ticketType.id, isGuestList: true }],
        },
      },
      include: { tickets: true },
    });
    return { ...created, grant, validUntil, ticket: grant.tickets[0] };
  }

  async function foundIds(admin: User, q: string) {
    const res = await list(admin, { q }).expect(200);
    return (res.body as TicketsPage).items.map((item) => item.id);
  }

  describe('buscar', () => {
    it('encuentra una entrada por el código del PDF, sin importar mayúsculas', async () => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();
      await freeTicket();
      const code = ticket.id.slice(0, 8);

      expect(await foundIds(admin, code.toUpperCase())).toEqual([ticket.id]);
      expect(await foundIds(admin, code.toLowerCase())).toEqual([ticket.id]);
    });

    it('encuentra una entrada por el correo de su dueño, de quien la compró o de quien recibió el QR free', async () => {
      const admin = await createAdmin();
      const purchased = await purchasedTicket({ transferred: true });
      const free = await freeTicket();

      expect(await foundIds(admin, 'NUEVA-DUENA@')).toEqual([
        purchased.ticket.id,
      ]);
      expect(await foundIds(admin, 'compradora@example')).toEqual([
        purchased.ticket.id,
      ]);
      expect(await foundIds(admin, 'invitada@')).toEqual([free.ticket.id]);
      expect(await foundIds(admin, 'nadie@example.com')).toEqual([]);
    });

    it('sin búsqueda lista las entradas de a 20, las más nuevas primero', async () => {
      const admin = await createAdmin();
      const { order, ticketType } = await purchasedTicket();
      await t.prisma.ticket.createMany({
        data: Array.from({ length: 20 }, (_, i) => ({
          orderId: order.id,
          ticketTypeId: ticketType.id,
          userId: order.userId,
          createdAt: hoursFromNow(i + 1),
        })),
      });
      const newest = await t.prisma.ticket.findFirstOrThrow({
        orderBy: { createdAt: 'desc' },
      });

      const first = (await list(admin).expect(200)).body as TicketsPage;
      const second = (await list(admin, { page: '2' }).expect(200))
        .body as TicketsPage;

      expect(first).toMatchObject({ total: 21, page: 1, limit: 20 });
      expect(first.items).toHaveLength(20);
      expect(first.items[0].id).toBe(newest.id);
      expect(second.items).toHaveLength(1);
    });
  });

  describe('lo que muestra de cada entrada', () => {
    it('una entrada comprada con link de RRPP y transferida trae evento, tipo, tanda, dueño, comprador y compra', async () => {
      const admin = await createAdmin();
      const { event, ticket, order } = await purchasedTicket({
        transferred: true,
        viaPromoter: true,
      });

      const res = await list(admin).expect(200);

      expect((res.body as TicketsPage).items).toEqual([
        {
          id: ticket.id,
          code: ticket.id.slice(0, 8).toUpperCase(),
          status: 'VALID',
          usedAt: null,
          event: {
            id: event.id,
            title: 'Evento de prueba',
            status: 'PUBLISHED',
            startDate: event.startDate.toISOString(),
            endDate: event.endDate.toISOString(),
            deletedAt: null,
          },
          ticketType: { name: 'General', batchName: 'Preventa' },
          owner: { name: 'Nueva dueña', email: 'nueva-duena@example.com' },
          ownerHasAccount: true,
          buyer: { name: 'Compradora', email: 'compradora@example.com' },
          origin: {
            type: 'PURCHASE',
            purchasedAt: order.createdAt.toISOString(),
            total: 1000,
            promoterName: 'RRPP Lucía',
          },
          cancelledByNeoPass: null,
        },
      ]);
    });

    it('si la entrada sigue siendo de quien la compró no repite al comprador', async () => {
      const admin = await createAdmin();
      await purchasedTicket();

      const [item] = ((await list(admin).expect(200)).body as TicketsPage)
        .items;

      expect(item.owner).toEqual({
        name: 'Compradora',
        email: 'compradora@example.com',
      });
      expect(item.buyer).toBeNull();
      expect(item.origin).toMatchObject({ promoterName: null });
    });

    it('una entrada usada trae la hora en que ingresó', async () => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();
      const usedAt = new Date('2026-10-10T02:40:00.000Z');
      await t.prisma.ticket.update({
        where: { id: ticket.id },
        data: { status: 'USED', usedAt },
      });

      const [item] = ((await list(admin).expect(200)).body as TicketsPage)
        .items;

      expect(item).toMatchObject({
        status: 'USED',
        usedAt: usedAt.toISOString(),
      });
    });

    it('un QR free trae a quién se mandó, quién lo mandó y su horario límite', async () => {
      const admin = await createAdmin();
      const { organizer, validUntil } = await freeTicket();

      const [item] = ((await list(admin).expect(200)).body as TicketsPage)
        .items;

      expect(item.owner).toEqual({
        name: 'Invitada',
        email: 'invitada@example.com',
      });
      expect(item.buyer).toBeNull();
      expect(item.ownerHasAccount).toBe(false);
      expect(item.origin).toEqual({
        type: 'FREE',
        sentBy: organizer.name,
        validUntil: validUntil.toISOString(),
        cancelledByOrganizer: false,
      });
    });

    it('nunca trae el QR, que es lo que deja entrar', async () => {
      const admin = await createAdmin();
      const purchased = await purchasedTicket();
      const free = await freeTicket();

      const res = await list(admin).expect(200);

      const body = JSON.stringify(res.body);
      expect(body).not.toContain(purchased.ticket.qrCode);
      expect(body).not.toContain(free.ticket.qrCode);
      expect(body).not.toContain('qrCode');
    });
  });

  describe('reenviar', () => {
    it('manda el PDF de una entrada comprada al correo de su dueño actual, con el QR vigente', async () => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket({ transferred: true });

      const res = await resend(admin, ticket.id).expect(201);

      expect(res.body).toEqual({ sentTo: 'nueva-duena@example.com' });
      const [[name, job]] = mailCalls();
      expect(name).toBe('send-tickets');
      expect(job).toMatchObject({
        to: 'nueva-duena@example.com',
        name: 'Nueva dueña',
      });
      expect(job.tickets).toEqual([
        expect.objectContaining({
          id: ticket.id,
          qrCode: ticket.qrCode,
          ticketTypeName: 'General',
        }),
      ]);
      const after = await t.prisma.ticket.findUniqueOrThrow({
        where: { id: ticket.id },
      });
      expect(after.qrCode).toBe(ticket.qrCode);
    });

    it('manda un QR free a quien lo recibió, con su horario límite', async () => {
      const admin = await createAdmin();
      const { ticket, validUntil } = await freeTicket();

      const res = await resend(admin, ticket.id).expect(201);

      expect(res.body).toEqual({ sentTo: 'invitada@example.com' });
      const [[name, job]] = mailCalls();
      expect(name).toBe('send-free-tickets');
      expect(job).toMatchObject({
        to: 'invitada@example.com',
        name: 'Invitada',
        validUntil: validUntil.toISOString(),
      });
      expect(job.tickets).toEqual([
        expect.objectContaining({ id: ticket.id, qrCode: ticket.qrCode }),
      ]);
    });

    it.each<[string, TicketStatus]>([
      ['usada', 'USED'],
      ['anulada', 'CANCELLED'],
      ['devuelta', 'REFUNDED'],
    ])('no reenvía una entrada %s', async (_, status) => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();
      await t.prisma.ticket.update({
        where: { id: ticket.id },
        data: { status },
      });

      await resend(admin, ticket.id).expect(409);

      expect(t.queues.mail.add).not.toHaveBeenCalled();
    });

    it.each([
      ['eliminado', { deletedAt: new Date() }],
      ['terminado', { startDate: hoursFromNow(-8), endDate: hoursFromNow(-2) }],
      ['cancelado', { status: 'CANCELLED' as const }],
    ])('no reenvía la entrada de un evento %s', async (_, eventChange) => {
      const admin = await createAdmin();
      const { event, ticket } = await purchasedTicket();
      await t.prisma.event.update({
        where: { id: event.id },
        data: eventChange,
      });

      await resend(admin, ticket.id).expect(409);

      expect(t.queues.mail.add).not.toHaveBeenCalled();
    });

    it('responde 404 si la entrada no existe', async () => {
      const admin = await createAdmin();

      await resend(admin, MISSING_ID).expect(404);
    });

    it(`después de ${RESENDS_PER_HOUR} reenvíos en una hora responde 429`, async () => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();

      for (let i = 0; i < RESENDS_PER_HOUR; i++) {
        await resend(admin, ticket.id, '10.2.0.1').expect(201);
      }
      await resend(admin, ticket.id, '10.2.0.1').expect(429);

      expect(t.queues.mail.add).toHaveBeenCalledTimes(RESENDS_PER_HOUR);
    });
  });

  describe('cambiar el QR', () => {
    it('el QR viejo deja de servir, el nuevo llega al correo del dueño y se le avisa', async () => {
      const admin = await createAdmin();
      const { organizer, owner, ticket } = await purchasedTicket({
        transferred: true,
      });

      const res = await resend(admin, ticket.id, undefined, {
        newQr: true,
      }).expect(201);

      expect(res.body).toEqual({ sentTo: 'nueva-duena@example.com' });
      const after = await ticketNow(ticket.id);
      expect(after.qrCode).not.toBe(ticket.qrCode);
      const [[, job]] = mailCalls();
      expect(job.tickets).toEqual([
        expect.objectContaining({ id: ticket.id, qrCode: after.qrCode }),
      ]);
      expect(await scan(organizer, ticket.qrCode)).toBe('INVALID');
      expect(await scan(organizer, after.qrCode)).toBe('NOT_STARTED');
      expect(await noticesOf(owner.id)).toEqual([
        expect.objectContaining({ title: 'Tu entrada tiene un QR nuevo' }),
      ]);
    });

    it('un QR free nuevo va a quien lo recibió', async () => {
      const admin = await createAdmin();
      const { ticket } = await freeTicket();

      await resend(admin, ticket.id, undefined, { newQr: true }).expect(201);

      const after = await ticketNow(ticket.id);
      expect(after.qrCode).not.toBe(ticket.qrCode);
      const [[name, job]] = mailCalls();
      expect(name).toBe('send-free-tickets');
      expect(job.tickets).toEqual([
        expect.objectContaining({ qrCode: after.qrCode }),
      ]);
    });

    it('no cambia el QR de una entrada que no es válida', async () => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();
      await t.prisma.ticket.update({
        where: { id: ticket.id },
        data: { status: 'USED' },
      });

      await resend(admin, ticket.id, undefined, { newQr: true }).expect(409);

      expect((await ticketNow(ticket.id)).qrCode).toBe(ticket.qrCode);
    });

    it('cuenta para el mismo tope que reenviar', async () => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();

      for (let i = 0; i < RESENDS_PER_HOUR; i++) {
        await resend(admin, ticket.id, '10.2.0.2').expect(201);
      }
      await resend(admin, ticket.id, '10.2.0.2', { newQr: true }).expect(429);

      expect((await ticketNow(ticket.id)).qrCode).toBe(ticket.qrCode);
    });
  });

  describe('anular', () => {
    it('con motivo y contraseña: la puerta la rechaza, la plata y el cupo no cambian y se avisa sin el motivo', async () => {
      const admin = await createAdmin();
      const { organizer, owner, order, ticket, ticketType } =
        await purchasedTicket();
      const soldBefore = (
        await t.prisma.ticketType.findUniqueOrThrow({
          where: { id: ticketType.id },
        })
      ).sold;

      const res = await cancel(admin, ticket.id).expect(201);

      expect(res.body).toEqual({ id: ticket.id, status: 'CANCELLED' });
      expect(await scan(organizer, ticket.qrCode)).toBe('INVALID');
      const orderAfter = await t.prisma.order.findUniqueOrThrow({
        where: { id: order.id },
      });
      expect(orderAfter.status).toBe('PAID');
      const typeAfter = await t.prisma.ticketType.findUniqueOrThrow({
        where: { id: ticketType.id },
      });
      expect(typeAfter.sold).toBe(soldBefore);

      const ownerNotices = await noticesOf(owner.id);
      const organizerNotices = await noticesOf(organizer.id);
      expect(ownerNotices).toEqual([
        expect.objectContaining({ title: 'NeoPass anuló tu entrada' }),
      ]);
      expect(organizerNotices).toEqual([
        expect.objectContaining({
          title: 'NeoPass anuló una entrada de Evento de prueba',
          message: expect.stringContaining('Mercado Pago') as string,
        }),
      ]);
      expect(JSON.stringify([ownerNotices, organizerNotices])).not.toContain(
        REASON,
      );

      const [item] = ((await list(admin).expect(200)).body as TicketsPage)
        .items;
      expect(item).toMatchObject({
        status: 'CANCELLED',
        cancelledByNeoPass: { reason: REASON },
      });
    });

    it('un QR free sin cuenta solo se le avisa al organizador', async () => {
      const admin = await createAdmin();
      const { organizer, ticket } = await freeTicket();

      await cancel(admin, ticket.id).expect(201);

      expect(await noticesOf(organizer.id)).toEqual([
        expect.objectContaining({
          message: expect.stringMatching(
            /^El QR free .* ya no sirve/,
          ) as string,
        }),
      ]);
      expect(await t.prisma.notification.count()).toBe(1);
    });

    it('sin motivo o con la contraseña mal no la anula, y la sesión sigue abierta', async () => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();

      await cancel(admin, ticket.id, { password: ADMIN_PASSWORD }).expect(400);
      await cancel(admin, ticket.id, {
        reason: '  ',
        password: ADMIN_PASSWORD,
      }).expect(400);
      const wrong = await cancel(admin, ticket.id, {
        reason: REASON,
        password: 'otra-cosa',
      });
      expect(wrong.status).toBe(403);
      expect((wrong.body as { message: string }).message).toBe(
        'Contraseña incorrecta.',
      );

      expect((await ticketNow(ticket.id)).status).toBe('VALID');
      await http()
        .get('/auth/me')
        .set('Authorization', authHeader(t.app, admin))
        .expect(200);
    });

    it.each<[string, TicketStatus]>([
      ['usada', 'USED'],
      ['anulada', 'CANCELLED'],
      ['devuelta', 'REFUNDED'],
    ])('no anula una entrada %s', async (_, status) => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();
      await t.prisma.ticket.update({
        where: { id: ticket.id },
        data: { status },
      });

      await cancel(admin, ticket.id).expect(409);

      expect((await ticketNow(ticket.id)).status).toBe(status);
    });

    it('no anula la entrada de un evento terminado', async () => {
      const admin = await createAdmin();
      const { event, ticket } = await purchasedTicket();
      await t.prisma.event.update({
        where: { id: event.id },
        data: { startDate: hoursFromNow(-8), endDate: hoursFromNow(-2) },
      });

      await cancel(admin, ticket.id).expect(409);
    });

    it('si se escanea y se anula a la vez, gana una sola', async () => {
      const admin = await createAdmin();
      const { organizer, event, ticket } = await purchasedTicket();
      await openDoors(event.id);

      const [door, cancelled] = await Promise.all([
        scan(organizer, ticket.qrCode),
        cancel(admin, ticket.id),
      ]);

      const { status } = await ticketNow(ticket.id);
      if (status === 'USED') {
        expect(door).toBe('VALID');
        expect(cancelled.status).toBe(409);
      } else {
        expect(status).toBe('CANCELLED');
        expect(door).not.toBe('VALID');
        expect(cancelled.status).toBe(201);
      }
    });
  });

  describe('reactivar', () => {
    it('una entrada que anuló NeoPass vuelve a entrar con el mismo QR y se avisa', async () => {
      const admin = await createAdmin();
      const { organizer, owner, event, ticket } = await purchasedTicket();
      await cancel(admin, ticket.id).expect(201);
      await t.prisma.notification.deleteMany();

      const res = await action(admin, ticket.id, 'reactivate').expect(201);

      expect(res.body).toEqual({ id: ticket.id, status: 'VALID' });
      const after = await ticketNow(ticket.id);
      expect(after).toMatchObject({
        status: 'VALID',
        qrCode: ticket.qrCode,
        cancelledAt: null,
        cancelledById: null,
        cancellationReason: null,
      });
      expect(await noticesOf(owner.id)).toEqual([
        expect.objectContaining({ title: 'Tu entrada volvió a valer' }),
      ]);
      expect(await noticesOf(organizer.id)).toEqual([
        expect.objectContaining({
          title: 'NeoPass reactivó una entrada de Evento de prueba',
        }),
      ]);
      await openDoors(event.id);
      expect(await scan(organizer, ticket.qrCode)).toBe('VALID');
    });

    it('si después se devolvió el pago, queda devuelta y no se reactiva', async () => {
      const admin = await createAdmin();
      const { ticket } = await purchasedTicket();
      await cancel(admin, ticket.id).expect(201);
      await t.prisma.ticket.update({
        where: { id: ticket.id },
        data: { status: 'REFUNDED' },
      });

      await action(admin, ticket.id, 'reactivate').expect(409);

      expect((await ticketNow(ticket.id)).status).toBe('REFUNDED');
    });

    it('no reactiva un QR free que después anuló el organizador', async () => {
      const admin = await createAdmin();
      const { grant, ticket } = await freeTicket();
      await cancel(admin, ticket.id).expect(201);
      await t.prisma.freeTicketGrant.update({
        where: { id: grant.id },
        data: { cancelledAt: new Date() },
      });

      await action(admin, ticket.id, 'reactivate').expect(409);

      expect((await ticketNow(ticket.id)).status).toBe('CANCELLED');
    });

    it('no reactiva lo que no anuló NeoPass ni una entrada válida', async () => {
      const admin = await createAdmin();
      const valid = await purchasedTicket();
      const byOrganizer = await freeTicket();
      await t.prisma.ticket.update({
        where: { id: byOrganizer.ticket.id },
        data: { status: 'CANCELLED' },
      });

      await action(admin, valid.ticket.id, 'reactivate').expect(409);
      await action(admin, byOrganizer.ticket.id, 'reactivate').expect(409);
    });

    it('no reactiva la entrada de un evento terminado', async () => {
      const admin = await createAdmin();
      const { event, ticket } = await purchasedTicket();
      await cancel(admin, ticket.id).expect(201);
      await t.prisma.event.update({
        where: { id: event.id },
        data: { startDate: hoursFromNow(-8), endDate: hoursFromNow(-2) },
      });

      await action(admin, ticket.id, 'reactivate').expect(409);
    });
  });

  describe('acceso', () => {
    it.each(['CUSTOMER', 'ORGANIZER'] as const)(
      'una cuenta %s recibe 403 al buscar, reenviar, anular y reactivar',
      async (role) => {
        const user = await createUser(t.prisma, { role });
        const { ticket } = await purchasedTicket();

        await list(user).expect(403);
        await resend(user, ticket.id).expect(403);
        await cancel(user, ticket.id).expect(403);
        await action(user, ticket.id, 'reactivate').expect(403);

        expect(t.queues.mail.add).not.toHaveBeenCalled();
        expect((await ticketNow(ticket.id)).status).toBe('VALID');
      },
    );

    it('sin sesión responde 401', async () => {
      const { ticket } = await purchasedTicket();

      await list(null).expect(401);
      await resend(null, ticket.id).expect(401);
      await cancel(null, ticket.id).expect(401);
      await action(null, ticket.id, 'reactivate').expect(401);
    });
  });
});
