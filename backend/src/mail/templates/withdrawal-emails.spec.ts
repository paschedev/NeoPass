import {
  operationsText,
  withdrawalNoticeEmail,
  withdrawalReceiptEmail,
  WITHDRAWAL_REFUND_INSTRUCTION,
} from './withdrawal-emails';

const WITHDRAWAL = {
  code: 'ARR-7K2M9Q',
  amount: 11457,
  eventName: 'Fiesta de primavera',
  tickets: ['3 × General'],
};

describe('Mail al comprador que se arrepintió', () => {
  const build = (name = 'Ana') =>
    withdrawalReceiptEmail({
      name,
      organizerName: 'Productora Sur',
      withdrawal: WITHDRAWAL,
    });

  it('el asunto lleva el código', () => {
    expect(build().subject).toBe(
      'Recibimos tu arrepentimiento (código ARR-7K2M9Q)',
    );
  });

  it('dice el código, las entradas anuladas, el monto con el cargo y quién devuelve', () => {
    const { html, text } = build();

    for (const body of [html, text]) {
      expect(body).toContain('ARR-7K2M9Q');
      expect(body).toContain('3 × General');
      expect(body).toContain('$11.457');
      expect(body).toContain('Productora Sur');
      expect(body).toContain('dentro de los 5 días corridos');
    }
    expect(text).toContain('ya no sirven para entrar');
    expect(text).toContain('cargo de servicio incluido');
    expect(text).toContain('soporte@neopass.ar con este código');
  });

  it('escapa el nombre de la persona', () => {
    const { html } = build('Ana <b>');

    expect(html).not.toContain('<b>');
    expect(html).toContain('Ana &lt;b&gt;');
  });
});

describe('Mail al organizador por un arrepentimiento', () => {
  const build = (buyerName = 'Bruno Díaz') =>
    withdrawalNoticeEmail({
      name: 'Zanna',
      buyer: { name: buyerName, email: 'bruno@neopass.test' },
      operations: ['111', '222'],
      eventUrl: 'https://app.neopass.test/panel/eventos/e1',
      withdrawal: WITHDRAWAL,
    });

  it('el asunto nombra el evento', () => {
    expect(build().subject).toBe(
      'Arrepentimiento de una compra de Fiesta de primavera',
    );
  });

  it('lleva comprador, correo, monto, código, operaciones e instrucción', () => {
    const { html, text } = build();

    for (const body of [html, text]) {
      expect(body).toContain('Bruno Díaz');
      expect(body).toContain('bruno@neopass.test');
      expect(body).toContain('$11.457');
      expect(body).toContain('ARR-7K2M9Q');
      expect(body).toContain('N.° 111 y N.° 222');
      expect(body).toContain(WITHDRAWAL_REFUND_INSTRUCTION);
      expect(body).toContain('https://app.neopass.test/panel/eventos/e1');
    }
  });

  it('escapa el nombre del comprador', () => {
    const { html } = build('<img src=x>');

    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('&lt;img src=x&gt;');
  });
});

describe('operationsText', () => {
  it('una, varias o ninguna', () => {
    expect(operationsText(['1'])).toBe('N.° 1');
    expect(operationsText(['1', '2', '3'])).toBe('N.° 1, N.° 2 y N.° 3');
    expect(operationsText([])).toBe('sin número de operación');
  });
});
