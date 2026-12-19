import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import TicketModal from './TicketModal';
import type { MyTicket } from './types';

vi.mock('@/hooks/useUserSearch', () => ({
  useUserSearch: (term: string) =>
    term.length >= 3
      ? [{ id: 'u2', name: 'Bruno Díaz', email: 'b***@neopass.test' }]
      : [],
}));

const TICKET: MyTicket = {
  id: 'ticket-0001',
  status: 'VALID',
  qrCode: 'abcd1234-qr',
  freeTicket: null,
  withdrawable: null,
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

const deletedEvent = (byNeoPass: boolean) => ({
  ...TICKET,
  ticketType: {
    name: 'General',
    event: {
      ...TICKET.ticketType.event,
      deletion: {
        byNeoPass,
        organizerName: 'Productora Sur',
        contactEmail: 'reclamos@productora.test',
      },
    },
  },
});

const renderModal = (
  ticket: MyTicket = TICKET,
  onTransfer = vi.fn().mockResolvedValue(true),
  onWithdraw = vi.fn(),
) => {
  render(
    <TicketModal
      ticket={ticket}
      onClose={() => {}}
      onTransfer={onTransfer}
      transferring={false}
      onWithdraw={onWithdraw}
    />,
  );
  return onTransfer;
};

describe('TicketModal', () => {
  it('el QR arranca oculto y se revela al tocarlo', () => {
    renderModal();

    fireEvent.click(screen.getByText('Tocá para revelar'));

    expect(screen.queryByText('Tocá para revelar')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Ocultar QR' }),
    ).toBeInTheDocument();
  });

  it('una entrada anulada por una devolución no muestra el QR ni se puede transferir', () => {
    renderModal({ ...TICKET, status: 'REFUNDED' });

    expect(screen.getByText(/Entrada anulada/)).toBeInTheDocument();
    expect(screen.queryByText('Tocá para revelar')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Transferir/ }),
    ).not.toBeInTheDocument();
  });

  it('una entrada usada no se puede transferir', () => {
    renderModal({ ...TICKET, status: 'USED' });

    expect(
      screen.queryByRole('button', { name: /Transferir/ }),
    ).not.toBeInTheDocument();
  });

  it('una entrada de un evento que ya terminó no se puede transferir', () => {
    renderModal({
      ...TICKET,
      ticketType: {
        name: 'General',
        event: {
          ...TICKET.ticketType.event,
          startDate: '2026-01-10T23:00:00.000Z',
          endDate: '2026-01-11T07:00:00.000Z',
        },
      },
    });

    expect(
      screen.queryByRole('button', { name: /Transferir/ }),
    ).not.toBeInTheDocument();
  });

  it('una entrada de un evento eliminado avisa quién lo eliminó y cómo contactar al organizador, sin QR ni transferencia', () => {
    renderModal(deletedEvent(false));

    expect(
      screen.getByText('El organizador eliminó este evento'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'reclamos@productora.test' }),
    ).toHaveAttribute('href', 'mailto:reclamos@productora.test');
    expect(screen.getByText(/Productora Sur/)).toBeInTheDocument();
    expect(screen.queryByText('Tocá para revelar')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Transferir/ }),
    ).not.toBeInTheDocument();
  });

  it('si lo dio de baja NeoPass, el aviso lo dice', () => {
    renderModal(deletedEvent(true));

    expect(
      screen.getByText('NeoPass dio de baja este evento'),
    ).toBeInTheDocument();
  });

  it('muestra cuándo empieza y cuándo termina el evento', () => {
    renderModal();

    expect(
      screen.getByText('sáb, 10 oct, 20:00 a dom, 11 oct, 04:00'),
    ).toBeInTheDocument();
  });

  it('transfiere al usuario elegido en la búsqueda', () => {
    const onTransfer = renderModal();

    fireEvent.click(screen.getByRole('button', { name: /Transferir/ }));
    fireEvent.change(screen.getByPlaceholderText(/Buscar usuario/), {
      target: { value: 'bru' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Bruno Díaz/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));

    expect(onTransfer).toHaveBeenCalledWith(
      TICKET,
      expect.objectContaining({ id: 'u2' }),
    );
  });

  it('sin destinatario elegido no se puede confirmar', () => {
    renderModal();

    fireEvent.click(screen.getByRole('button', { name: /Transferir/ }));

    expect(screen.getByRole('button', { name: 'Confirmar' })).toBeDisabled();
  });

  describe('QR free', () => {
    const FREE: MyTicket = { ...TICKET, freeTicket: { validUntil: null } };

    it('muestra el QR pero no se puede transferir, y dice por qué', () => {
      renderModal(FREE);

      expect(screen.getByText('Tocá para revelar')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /Transferir/ }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText('Es una entrada de regalo: no se puede transferir.'),
      ).toBeInTheDocument();
    });

    it('con hora límite dice hasta cuándo deja entrar', () => {
      renderModal({
        ...FREE,
        freeTicket: { validUntil: '2099-10-11T04:00:00.000Z' },
      });

      expect(
        screen.getByText('Válida para entrar hasta el dom, 11 oct, 01:00'),
      ).toBeInTheDocument();
    });

    it('anulada por el organizador lo dice, sin hablar de devoluciones', () => {
      renderModal({ ...FREE, status: 'CANCELLED' });

      expect(
        screen.getByText(
          'El organizador anuló esta entrada y el QR ya no sirve para entrar.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/el pago se devolvió/)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/no se puede transferir/),
      ).not.toBeInTheDocument();
    });
  });

  describe('arrepentimiento', () => {
    const OFFER = {
      totalAmount: 3450,
      tickets: ['3 × General'],
      until: '2099-10-09T22:59:00.000Z',
    };

    it('si el servidor lo ofrece, el botón pide el arrepentimiento de esa compra', () => {
      const onWithdraw = vi.fn();
      renderModal({ ...TICKET, withdrawable: OFFER }, vi.fn(), onWithdraw);

      fireEvent.click(
        screen.getByRole('button', { name: 'Arrepentirme de la compra' }),
      );

      expect(onWithdraw).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'ticket-0001' }),
      );
    });

    it('si el servidor no lo ofrece, no hay botón', () => {
      renderModal();

      expect(
        screen.queryByRole('button', { name: /Arrepentirme/ }),
      ).not.toBeInTheDocument();
    });

    it('pedido, muestra el código y que el organizador devuelve el total, sin QR ni transferencia', () => {
      renderModal({
        ...TICKET,
        status: 'REFUNDED',
        withdrawal: { code: 'ARR-7K2M9Q', refunded: false },
      });

      expect(screen.getByText('Arrepentimiento pedido')).toBeInTheDocument();
      expect(screen.getByText('ARR-7K2M9Q')).toBeInTheDocument();
      expect(
        screen.getByText(
          /te devuelve el total por Mercado Pago dentro de los 5 días/,
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Entrada anulada/)).not.toBeInTheDocument();
      expect(screen.queryByText('Tocá para revelar')).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /Transferir/ }),
      ).not.toBeInTheDocument();
    });

    it('con la devolución registrada por Mercado Pago, lo dice', () => {
      renderModal({
        ...TICKET,
        status: 'REFUNDED',
        withdrawal: { code: 'ARR-7K2M9Q', refunded: true },
      });

      expect(
        screen.getByText(
          'Mercado Pago ya registró la devolución del total que pagaste.',
        ),
      ).toBeInTheDocument();
    });
  });

  it('cancelar vuelve a mostrar el botón de transferir', () => {
    renderModal();

    fireEvent.click(screen.getByRole('button', { name: /Transferir/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));

    expect(
      screen.getByRole('button', { name: /Transferir/ }),
    ).toBeInTheDocument();
  });
});
