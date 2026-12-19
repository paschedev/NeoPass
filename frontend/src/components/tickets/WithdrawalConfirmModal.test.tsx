import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import WithdrawalConfirmModal from './WithdrawalConfirmModal';
import type { MyTicket } from './types';

const TICKET: MyTicket = {
  id: 'ticket-0001',
  status: 'VALID',
  qrCode: 'abcd1234-qr',
  freeTicket: null,
  withdrawable: {
    totalAmount: 3450,
    tickets: ['2 × General', '1 × VIP'],
    until: '2099-10-09T22:59:00.000Z',
  },
  withdrawal: null,
  ticketType: {
    name: 'General',
    event: {
      title: 'Fiesta de primavera',
      startDate: '2099-10-10T23:00:00.000Z',
      endDate: '2099-10-11T07:00:00.000Z',
      status: 'PUBLISHED',
      venueName: 'Club Central',
      deletion: null,
    },
  },
};

const onCancel = vi.fn();
const onConfirm = vi.fn();

const renderConfirm = (ticket: MyTicket | null = TICKET, withdrawing = false) =>
  render(
    <WithdrawalConfirmModal
      ticket={ticket}
      withdrawing={withdrawing}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />,
  );

describe('WithdrawalConfirmModal', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('muestra las entradas que se anulan, el total con el cargo y que no se puede deshacer', () => {
    renderConfirm();

    expect(
      screen.getByRole('dialog', { name: 'Arrepentirte de la compra' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Fiesta de primavera')).toBeInTheDocument();
    expect(screen.getByText('2 × General')).toBeInTheDocument();
    expect(screen.getByText('1 × VIP')).toBeInTheDocument();
    expect(screen.getByText('$3.450')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Todo lo que pagaste, con el cargo de servicio incluido.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/hasta el vie, 9 oct, 19:59/)).toBeInTheDocument();
    expect(screen.getByText(/No se puede deshacer/)).toBeInTheDocument();
  });

  it('confirmar pide el arrepentimiento con esa entrada', () => {
    renderConfirm();

    fireEvent.click(screen.getByRole('button', { name: 'Sí, arrepentirme' }));

    expect(onConfirm).toHaveBeenCalledWith(TICKET);
  });

  it('cancelar no pide nada', () => {
    renderConfirm();

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('mientras se anula, los botones quedan deshabilitados y Escape no cierra', () => {
    renderConfirm(TICKET, true);

    expect(screen.getByRole('button', { name: 'Anulando...' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancelar' })).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('sin entrada o sin arrepentimiento disponible no se abre', () => {
    renderConfirm({ ...TICKET, withdrawable: null });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
