import { Event, TicketType, User } from '@prisma/client';
import request from 'supertest';
import { authHeader } from './utils/auth';
import { createBatch, createOrganizerWithEvent } from './utils/factories';
import { createTestApp, TestApp } from './utils/test-app';
import { resetDb } from './utils/test-database';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

type GrantResponse = { id: string; validUntil: string | null };
type FreeTicketsJob = { validUntil: string | null };

const later = (date: Date, ms: number) => new Date(date.getTime() + ms);

describe('Hora límite de los QR free al cambiar la fecha del evento', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  beforeEach(() => resetDb(t.prisma));

  afterAll(() => t.close());

  function send(
    user: User,
    event: Event,
    ticketType: TicketType,
    validUntil: Date | null,
  ) {
    return request(t.app.getHttpServer())
      .post(`/events/organizer/${event.id}/free-tickets`)
      .set('Authorization', authHeader(t.app, user))
      .send({
        ticketTypeId: ticketType.id,
        quantity: 1,
        email: 'invitada@example.com',
        ...(validUntil && { validUntil: validUntil.toISOString() }),
      })
      .expect(201)
      .then((res) => res.body as GrantResponse);
  }

  function edit(user: User, event: Event, changes: Record<string, unknown>) {
    return request(t.app.getHttpServer())
      .put(`/events/${event.id}`)
      .set('Authorization', authHeader(t.app, user))
      .send(changes);
  }

  async function deadlineOf(grant: GrantResponse) {
    const stored = await t.prisma.freeTicketGrant.findUniqueOrThrow({
      where: { id: grant.id },
    });
    return stored.validUntil;
  }

  // The event starts in a week and lasts 6 hours; its free ticket lets
  // people in until 2 hours after the start.
  async function setup() {
    const s = await createOrganizerWithEvent(t.prisma);
    const grant = await send(
      s.organizer,
      s.event,
      s.ticketType,
      later(s.event.startDate, 2 * HOUR_MS),
    );
    return { ...s, grant };
  }

  // Start and end moved by the same amount.
  const moved = (event: Event, ms: number) => ({
    startDate: later(event.startDate, ms).toISOString(),
    endDate: later(event.endDate, ms).toISOString(),
  });

  it('si el evento pasa una semana después, la hora límite también', async () => {
    const s = await setup();

    await edit(s.organizer, s.event, moved(s.event, 7 * DAY_MS)).expect(200);

    expect(await deadlineOf(s.grant)).toEqual(
      later(s.event.startDate, 7 * DAY_MS + 2 * HOUR_MS),
    );
  });

  it('si el evento se adelanta 2 horas, la hora límite también', async () => {
    const s = await setup();

    await edit(s.organizer, s.event, moved(s.event, -2 * HOUR_MS)).expect(200);

    expect(await deadlineOf(s.grant)).toEqual(s.event.startDate);
  });

  it('un QR free sin hora límite sigue sin límite', async () => {
    const s = await setup();
    const open = await send(s.organizer, s.event, s.ticketType, null);

    await edit(s.organizer, s.event, moved(s.event, DAY_MS)).expect(200);

    expect(await deadlineOf(open)).toBeNull();
  });

  it('si la hora límite corrida queda después del fin nuevo, queda en el fin', async () => {
    const s = await setup();
    const startDate = later(s.event.startDate, DAY_MS);
    const endDate = later(startDate, HOUR_MS);

    await edit(s.organizer, s.event, {
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
    }).expect(200);

    expect(await deadlineOf(s.grant)).toEqual(endDate);
  });

  it('si solo se acorta el fin y queda antes de la hora límite, la hora límite pasa a ser el fin', async () => {
    const s = await setup();
    const endDate = later(s.event.startDate, HOUR_MS);

    await edit(s.organizer, s.event, {
      endDate: endDate.toISOString(),
    }).expect(200);

    expect(await deadlineOf(s.grant)).toEqual(endDate);
  });

  it('si solo se alarga el fin, la hora límite no se mueve', async () => {
    const s = await setup();

    await edit(s.organizer, s.event, {
      endDate: later(s.event.endDate, 3 * HOUR_MS).toISOString(),
    }).expect(200);

    expect((await deadlineOf(s.grant))?.toISOString()).toBe(s.grant.validUntil);
  });

  it('cambiar el título o el lugar no toca la hora límite', async () => {
    const s = await setup();

    await edit(s.organizer, s.event, {
      title: 'Título nuevo',
      venueName: 'Otro club',
    }).expect(200);

    expect((await deadlineOf(s.grant))?.toISOString()).toBe(s.grant.validUntil);
  });

  it('los QR free de otro evento del mismo organizador no se tocan', async () => {
    const s = await setup();
    const other = await t.prisma.event.create({
      data: {
        title: 'Otro evento',
        description: 'Otro evento del mismo organizador',
        startDate: s.event.startDate,
        endDate: s.event.endDate,
        status: 'PUBLISHED',
        organizerId: s.organizer.id,
      },
    });
    const { ticketType } = await createBatch(t.prisma, {
      eventId: other.id,
      name: 'Preventa',
      price: 1000,
      stock: 100,
    });
    const otherGrant = await send(
      s.organizer,
      other,
      ticketType,
      later(other.startDate, 2 * HOUR_MS),
    );

    await edit(s.organizer, s.event, moved(s.event, DAY_MS)).expect(200);

    expect((await deadlineOf(otherGrant))?.toISOString()).toBe(
      otherGrant.validUntil,
    );
  });

  it('editar desde el formulario, que manda también las tandas, corre la hora límite igual', async () => {
    const s = await setup();

    await edit(s.organizer, s.event, {
      ...moved(s.event, DAY_MS),
      batches: [
        {
          id: s.batch.id,
          name: s.batch.name,
          isVisible: true,
          ticketTypes: [
            { id: s.ticketType.id, name: 'General', price: 1000, stock: 100 },
          ],
        },
      ],
    }).expect(200);

    expect(await deadlineOf(s.grant)).toEqual(
      later(s.event.startDate, DAY_MS + 2 * HOUR_MS),
    );
  });

  it('al reenviar después del cambio, el mail lleva la hora límite nueva', async () => {
    const s = await setup();
    await edit(s.organizer, s.event, moved(s.event, DAY_MS)).expect(200);
    await t.prisma.freeTicketGrant.update({
      where: { id: s.grant.id },
      data: { lastSentAt: new Date(Date.now() - 11 * MINUTE_MS) },
    });

    await request(t.app.getHttpServer())
      .post(`/events/organizer/${s.event.id}/free-tickets/${s.grant.id}/resend`)
      .set('Authorization', authHeader(t.app, s.organizer))
      .expect(201);

    const calls = t.queues.mail.add.mock.calls as [string, FreeTicketsJob][];
    expect(calls.at(-1)?.[1].validUntil).toBe(
      later(s.event.startDate, DAY_MS + 2 * HOUR_MS).toISOString(),
    );
  });
});
