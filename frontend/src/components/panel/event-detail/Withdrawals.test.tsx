import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import Withdrawals from './Withdrawals';
import type { PurchaseWithdrawal } from './types';

const withdrawal = (
  changes: Partial<PurchaseWithdrawal> = {},
): PurchaseWithdrawal => ({
  id: 'w1',
  code: 'ARR-7K2M9Q',
  amount: 3450,
  createdAt: '2026-12-01T18:00:00.000Z',
  refundedAt: null,
  buyer: { name: 'Bruno Díaz', email: 'bruno@neopass.test' },
  tickets: 3,
  operations: ['123456789'],
  ...changes,
});

describe('Withdrawals', () => {
  it('cada arrepentimiento muestra comprador, código, entradas, operación y monto', () => {
    render(<Withdrawals withdrawals={[withdrawal()]} />);

    const item = screen.getByRole('listitem', {
      name: 'Arrepentimiento ARR-7K2M9Q',
    });
    expect(within(item).getByText(/Bruno Díaz/)).toBeInTheDocument();
    expect(
      within(item).getByRole('link', { name: 'bruno@neopass.test' }),
    ).toHaveAttribute('href', 'mailto:bruno@neopass.test');
    expect(within(item).getByText('ARR-7K2M9Q')).toBeInTheDocument();
    expect(within(item).getByText(/3 entradas/)).toBeInTheDocument();
    expect(
      within(item).getByText('Operación de Mercado Pago: N.° 123456789'),
    ).toBeInTheDocument();
    expect(within(item).getByText('$3.450')).toBeInTheDocument();
    expect(within(item).getByText('Falta devolver')).toBeInTheDocument();
  });

  it('cuando Mercado Pago registró la devolución, figura como devuelta', () => {
    render(
      <Withdrawals
        withdrawals={[withdrawal({ refundedAt: '2026-12-02T12:00:00.000Z' })]}
      />,
    );

    expect(screen.getByText('Devuelta')).toBeInTheDocument();
    expect(screen.queryByText('Falta devolver')).not.toBeInTheDocument();
  });

  it('un pago combinado muestra los números de cada parte', () => {
    render(
      <Withdrawals
        withdrawals={[withdrawal({ operations: ['111', '222'], tickets: 1 })]}
      />,
    );

    expect(
      screen.getByText('Operación de Mercado Pago: N.° 111, N.° 222'),
    ).toBeInTheDocument();
    expect(screen.getByText(/1 entrada ·/)).toBeInTheDocument();
  });

  it('sin arrepentimientos no muestra nada', () => {
    const { container } = render(<Withdrawals withdrawals={[]} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('si no se pudieron cargar, lo dice', () => {
    render(<Withdrawals withdrawals={null} />);

    expect(
      screen.getByText('No pudimos cargar los arrepentimientos.'),
    ).toBeInTheDocument();
  });
});
