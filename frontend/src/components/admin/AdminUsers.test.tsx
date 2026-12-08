import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { apiFetch } from '@/utils/api';
import toast from '@/utils/toast';
import AdminUsers from './AdminUsers';

vi.mock('@/utils/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/utils/toast', () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));

const adminUser = (overrides = {}) => ({
  id: 'u1',
  name: 'Ana Pérez',
  email: 'ana@example.com',
  avatarUrl: null,
  role: 'ORGANIZER',
  createdAt: '2026-10-10T15:00:00.000Z',
  emailVerified: true,
  hasPassword: true,
  hasGoogle: true,
  hasLinkedMp: true,
  companyName: 'Productora Sur',
  phone: '+5493534000000',
  eventCount: 2,
  ticketCount: 1,
  suspension: null,
  ...overrides,
});

const usersPage = (items: object[]) => ({
  items,
  total: items.length,
  page: 1,
  limit: 20,
});

function server(page: object, saved: Response = Response.json({})) {
  vi.mocked(apiFetch).mockImplementation(async (url, options) =>
    options?.method === 'POST' ? saved : Response.json(page),
  );
}

const renderUsers = (search = '') =>
  render(<AdminUsers search={search} onSearch={vi.fn()} />);

const userCard = (email = 'ana@example.com') =>
  screen.findByRole('article', { name: `Cuenta de ${email}` });

describe('Panel ADMIN: usuarios', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('la ficha dice cómo entra, qué tiene y lleva a sus eventos y sus entradas', async () => {
    server(usersPage([adminUser()]));

    renderUsers('ana');

    const card = await userCard();
    expect(apiFetch).toHaveBeenCalledWith('/admin/users?q=ana&page=1');
    expect(card).toHaveTextContent('Ana Pérez');
    expect(card).toHaveTextContent('Organizador');
    expect(card).toHaveTextContent('Contraseña y Google');
    expect(card).toHaveTextContent('Productora Sur');
    expect(card).toHaveTextContent('+5493534000000');
    expect(card).toHaveTextContent('Vinculado');
    expect(card).toHaveTextContent('10/10/2026');
    expect(card).toHaveTextContent('2 eventos · 1 entrada');
    expect(card).not.toHaveTextContent('CORREO SIN CONFIRMAR');
    expect(
      within(card).getByRole('link', { name: 'Ver sus eventos' }),
    ).toHaveAttribute('href', '/panel/admin?tab=eventos&q=ana%40example.com');
    expect(
      within(card).getByRole('link', { name: 'Ver sus entradas' }),
    ).toHaveAttribute('href', '/panel/admin?tab=tickets&q=ana%40example.com');
  });

  it('una cuenta sin eventos ni entradas no ofrece ir a ellos, y avisa si no confirmó el correo', async () => {
    server(
      usersPage([
        adminUser({
          role: 'CUSTOMER',
          emailVerified: false,
          hasGoogle: false,
          eventCount: 0,
          ticketCount: 0,
          companyName: null,
          phone: null,
        }),
      ]),
    );

    renderUsers();

    const card = await userCard();
    expect(card).toHaveTextContent('CORREO SIN CONFIRMAR');
    expect(card).not.toHaveTextContent('Mercado Pago');
    expect(within(card).queryByRole('link')).not.toBeInTheDocument();
  });

  it('suspender pide motivo y contraseña, y la ficha queda suspendida', async () => {
    server(usersPage([adminUser()]));
    renderUsers();

    fireEvent.click(
      within(await userCard()).getByRole('button', {
        name: 'Suspender la cuenta de ana@example.com',
      }),
    );
    const dialog = screen.getByRole('dialog', {
      name: 'Suspender la cuenta de Ana Pérez',
    });
    expect(dialog).toHaveTextContent(
      'Sus entradas siguen valiendo y sus eventos siguen como están.',
    );
    const confirm = within(dialog).getByRole('button', { name: 'Suspender' });
    expect(confirm).toBeDisabled();
    fireEvent.change(
      within(dialog).getByLabelText('Motivo (solo lo ve NeoPass)'),
      { target: { value: 'Compras con tarjetas robadas' } },
    );
    fireEvent.change(within(dialog).getByLabelText('Tu contraseña'), {
      target: { value: 'clave' },
    });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Cuenta suspendida'),
    );
    expect(apiFetch).toHaveBeenCalledWith('/admin/users/u1/suspend', {
      method: 'POST',
      body: JSON.stringify({
        reason: 'Compras con tarjetas robadas',
        password: 'clave',
      }),
    });
    const card = await userCard();
    expect(card).toHaveTextContent('SUSPENDIDA');
    expect(card).toHaveTextContent('Compras con tarjetas robadas');
    expect(
      within(card).getByRole('button', {
        name: 'Reactivar la cuenta de ana@example.com',
      }),
    ).toBeInTheDocument();
  });

  it('reactivar no pide contraseña', async () => {
    server(
      usersPage([
        adminUser({
          suspension: { at: '2026-12-07T15:30:00.000Z', reason: 'Fraude' },
        }),
      ]),
    );
    renderUsers();

    fireEvent.click(
      within(await userCard()).getByRole('button', {
        name: 'Reactivar la cuenta de ana@example.com',
      }),
    );
    const dialog = screen.getByRole('dialog');
    expect(
      within(dialog).queryByLabelText('Tu contraseña'),
    ).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reactivar' }));

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Cuenta reactivada'),
    );
    expect(apiFetch).toHaveBeenCalledWith('/admin/users/u1/reactivate', {
      method: 'POST',
      body: '{}',
    });
    expect(await userCard()).not.toHaveTextContent('SUSPENDIDA');
  });

  it('una cuenta ADMIN no se puede suspender', async () => {
    server(usersPage([adminUser({ role: 'ADMIN' })]));

    renderUsers();

    expect(
      within(await userCard()).queryByRole('button', { name: /suspender/i }),
    ).not.toBeInTheDocument();
  });
});
