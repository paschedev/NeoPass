import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { authHeader } from './utils/auth';
import {
  createOrder,
  createOrganizerWithEvent,
  createTicket,
  createUser,
} from './utils/factories';
import { googleCredential } from './utils/google';
import { mockTurnstile } from './utils/network';
import { createTestApp, TestApp } from './utils/test-app';
import { resetDb } from './utils/test-database';

type User = Parameters<typeof authHeader>[1];

const ADMIN_PASSWORD = 'clave-del-admin';
const USER_PASSWORD = 'clave-de-la-cuenta';
const REASON = 'Compras con tarjetas robadas';
const REASON_AND_PASSWORD = { reason: REASON, password: ADMIN_PASSWORD };

type AdminUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  emailVerified: boolean;
  hasPassword: boolean;
  hasGoogle: boolean;
  hasLinkedMp: boolean;
  companyName: string | null;
  phone: string | null;
  eventCount: number;
  ticketCount: number;
  suspension: { at: string; reason: string } | null;
};

type UsersPage = { items: AdminUser[]; total: number };

describe('Panel ADMIN: usuarios', () => {
  let t: TestApp;
  let ipCount = 0;

  beforeAll(async () => {
    t = await createTestApp();
  });

  beforeEach(async () => {
    await resetDb(t.prisma);
    mockTurnstile(true);
  });

  afterAll(() => t.close());

  const http = () => request(t.app.getHttpServer());
  const createAdmin = async () =>
    createUser(t.prisma, {
      role: 'ADMIN',
      email: 'admin@neopass.test',
      passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 4),
    });

  // A buyer who signs in with a password and has a ticket for an event.
  async function buyerWithTicket() {
    const created = await createOrganizerWithEvent(t.prisma);
    const buyer = await createUser(t.prisma, {
      name: 'Compradora Pérez',
      email: 'compradora@example.com',
      passwordHash: await bcrypt.hash(USER_PASSWORD, 4),
      googleId: 'google-compradora',
    });
    const order = await createOrder(t.prisma, {
      user: buyer,
      ticketType: created.ticketType,
      status: 'PAID',
    });
    const ticket = await createTicket(t.prisma, {
      order,
      ticketType: created.ticketType,
      ownerId: buyer.id,
    });
    return { ...created, buyer, ticket };
  }

  function list(user: User | null, query: Record<string, string> = {}) {
    const req = http().get('/admin/users').query(query);
    return user ? req.set('Authorization', authHeader(t.app, user)) : req;
  }

  function action(
    user: User | null,
    userId: string,
    name: 'suspend' | 'reactivate',
    body: object = {},
  ) {
    const req = http()
      .post(`/admin/users/${userId}/${name}`)
      .set('X-Forwarded-For', `10.4.0.${++ipCount}`)
      .send(body);
    return user ? req.set('Authorization', authHeader(t.app, user)) : req;
  }

  const suspend = (user: User | null, userId: string, body?: object) =>
    action(user, userId, 'suspend', body ?? REASON_AND_PASSWORD);

  function login(email: string) {
    return http()
      .post('/auth/login')
      .set('X-Forwarded-For', `10.5.0.${++ipCount}`)
      .send({ email, password: USER_PASSWORD, captchaToken: 'captcha' });
  }

  async function foundEmails(admin: User, q: string) {
    const res = await list(admin, { q }).expect(200);
    return (res.body as UsersPage).items.map((item) => item.email);
  }

  describe('buscar', () => {
    it('encuentra una cuenta por parte del correo o del nombre, sin importar mayúsculas', async () => {
      const admin = await createAdmin();
      await buyerWithTicket();

      expect(await foundEmails(admin, 'COMPRADORA@')).toEqual([
        'compradora@example.com',
      ]);
      expect(await foundEmails(admin, 'pérez')).toEqual([
        'compradora@example.com',
      ]);
      expect(await foundEmails(admin, 'nadie@')).toEqual([]);
    });

    it('la ficha dice cómo entra y qué tiene, sin ningún secreto', async () => {
      const admin = await createAdmin();
      const { organizer, buyer } = await buyerWithTicket();
      await t.prisma.organizerProfile.create({
        data: {
          userId: organizer.id,
          companyName: 'Productora Sur',
          phone: '+5493534000000',
        },
      });

      const res = await list(admin).expect(200);
      const items = (res.body as UsersPage).items;

      expect(items.find((item) => item.id === buyer.id)).toEqual({
        id: buyer.id,
        name: 'Compradora Pérez',
        email: 'compradora@example.com',
        avatarUrl: null,
        role: 'CUSTOMER',
        createdAt: buyer.createdAt.toISOString(),
        emailVerified: false,
        hasPassword: true,
        hasGoogle: true,
        hasLinkedMp: false,
        companyName: null,
        phone: null,
        eventCount: 0,
        ticketCount: 1,
        suspension: null,
      });
      expect(items.find((item) => item.id === organizer.id)).toMatchObject({
        role: 'ORGANIZER',
        hasLinkedMp: true,
        companyName: 'Productora Sur',
        phone: '+5493534000000',
        eventCount: 1,
      });
      const body = JSON.stringify(res.body);
      expect(body).not.toContain('passwordHash');
      expect(body).not.toContain('google-compradora');
      expect(body).not.toContain('mercadoPago');
    });
  });

  describe('suspender', () => {
    it('con motivo y contraseña: su sesión se corta, no puede volver a entrar y su entrada sigue valiendo', async () => {
      const admin = await createAdmin();
      const { organizer, buyer, ticket } = await buyerWithTicket();

      const res = await suspend(admin, buyer.id).expect(201);

      expect(res.body).toMatchObject({ id: buyer.id });
      await http()
        .get('/auth/me')
        .set('Authorization', authHeader(t.app, buyer))
        .expect(401);
      const denied = await login(buyer.email);
      expect(denied.status).toBe(403);
      expect((denied.body as { message: string }).message).toMatch(
        /Tu cuenta está suspendida/,
      );
      const google = await http()
        .post('/auth/google')
        .set('X-Forwarded-For', `10.5.0.${++ipCount}`)
        .send({
          credential: googleCredential({
            sub: 'google-compradora',
            email: buyer.email,
          }),
        });
      expect(google.status).toBe(403);

      const door = await http()
        .post('/tickets/check-in')
        .set('Authorization', authHeader(t.app, organizer))
        .send({ qrCode: ticket.qrCode });
      expect((door.body as { status: string }).status).not.toBe('INVALID');

      const [item] = (
        (await list(admin, { q: buyer.email }).expect(200)).body as UsersPage
      ).items;
      expect(item.suspension).toMatchObject({ reason: REASON });
    });

    it('sin motivo o con la contraseña mal no la suspende', async () => {
      const admin = await createAdmin();
      const { buyer } = await buyerWithTicket();

      await suspend(admin, buyer.id, { password: ADMIN_PASSWORD }).expect(400);
      const wrong = await suspend(admin, buyer.id, {
        reason: REASON,
        password: 'otra-cosa',
      });
      expect(wrong.status).toBe(403);

      await login(buyer.email).expect(201);
    });

    it('no suspende una cuenta ADMIN ni una ya suspendida', async () => {
      const admin = await createAdmin();
      const other = await createUser(t.prisma, { role: 'ADMIN' });
      const { buyer } = await buyerWithTicket();
      await suspend(admin, buyer.id).expect(201);

      await suspend(admin, other.id).expect(409);
      await suspend(admin, admin.id).expect(409);
      await suspend(admin, buyer.id).expect(409);
    });

    it('reactivar la deja entrar de nuevo, y solo si estaba suspendida', async () => {
      const admin = await createAdmin();
      const { buyer } = await buyerWithTicket();
      await action(admin, buyer.id, 'reactivate').expect(409);
      await suspend(admin, buyer.id).expect(201);

      await action(admin, buyer.id, 'reactivate').expect(201);

      await login(buyer.email).expect(201);
      const saved = await t.prisma.user.findUniqueOrThrow({
        where: { id: buyer.id },
      });
      expect(saved).toMatchObject({
        suspendedAt: null,
        suspendedById: null,
        suspensionReason: null,
      });
    });
  });

  describe('acceso', () => {
    it.each(['CUSTOMER', 'ORGANIZER'] as const)(
      'una cuenta %s recibe 403 al buscar, suspender y reactivar',
      async (role) => {
        const user = await createUser(t.prisma, { role });
        const { buyer } = await buyerWithTicket();

        await list(user).expect(403);
        await suspend(user, buyer.id).expect(403);
        await action(user, buyer.id, 'reactivate').expect(403);

        await login(buyer.email).expect(201);
      },
    );

    it('sin sesión responde 401', async () => {
      const { buyer } = await buyerWithTicket();

      await list(null).expect(401);
      await suspend(null, buyer.id).expect(401);
      await action(null, buyer.id, 'reactivate').expect(401);
    });
  });
});
