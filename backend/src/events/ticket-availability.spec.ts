import { publicAvailability } from './ticket-availability';

describe('publicAvailability', () => {
  const left = (stock: number, sold: number, reserved = 0) =>
    publicAvailability({ stock, sold, reserved });

  it('con más del 10 % libre solo dice que hay entradas', () => {
    expect(left(200, 50)).toEqual({
      availability: 'AVAILABLE',
      maxPerOrder: 10,
    });
    expect(left(200, 179).availability).toBe('AVAILABLE');
  });

  it('con el 10 % libre o menos avisa que son las últimas', () => {
    expect(left(200, 180).availability).toBe('LAST_ONES');
    expect(left(200, 199)).toEqual({
      availability: 'LAST_ONES',
      maxPerOrder: 1,
    });
  });

  it('redondea el 10 % para arriba: un stock chico avisa en su última entrada', () => {
    expect(left(5, 3).availability).toBe('AVAILABLE');
    expect(left(5, 4).availability).toBe('LAST_ONES');
    expect(left(15, 13).availability).toBe('LAST_ONES');
  });

  it('las reservas sin pagar cuentan como tomadas', () => {
    expect(left(100, 10, 5)).toEqual({
      availability: 'AVAILABLE',
      maxPerOrder: 10,
    });
    expect(left(100, 85, 5).availability).toBe('LAST_ONES');
  });

  it('el carrito deja sumar lo que queda, hasta el máximo por compra', () => {
    expect(left(100, 93).maxPerOrder).toBe(7);
    expect(left(100, 0).maxPerOrder).toBe(10);
  });

  it('sin entradas libres está agotada y no deja sumar ninguna', () => {
    expect(left(100, 95, 5)).toEqual({
      availability: 'SOLD_OUT',
      maxPerOrder: 0,
    });
  });
});
