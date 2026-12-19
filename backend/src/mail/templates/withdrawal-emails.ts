import { formatPesos } from '../../common/amounts';
import { SUPPORT_EMAIL } from '../mail-addresses';
import { escapeHtml } from '../escape-html';
import { button, layout, STYLES, TEXT_FOOTER } from './layout';

// What the buyer and the organizer read about a withdrawal. The buyer's mail is
// the receipt with the code (Disp. 954/2025): the only mail besides sign-in
// and tickets.

export interface WithdrawalForMail {
  code: string;
  amount: number;
  eventName: string;
  // "2 × General", one line per ticket type.
  tickets: string[];
}

// Instruction to the organizer, the same in the mail and in the notice.
export const WITHDRAWAL_REFUND_INSTRUCTION =
  'Hacé una devolución total desde Mercado Pago dentro de los 5 días, y siempre antes del evento.';

const CODE_BOX = (label: string, code: string) => `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 0 0 16px; border: 1px solid #e4e4e7; border-radius: 12px;">
        <tr>
          <td align="center" style="padding: 16px 20px;">
            <p style="margin: 0 0 4px; font-size: 13px; line-height: 18px; color: #71717a;">${escapeHtml(label)}</p>
            <p style="margin: 0; font-size: 24px; line-height: 32px; font-weight: 700; letter-spacing: 2px; color: #18181b;">${escapeHtml(code)}</p>
          </td>
        </tr>
      </table>`;

// Label and value rows, values already escaped by the caller.
function detailsHtml(rows: [string, string][]) {
  return `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 0 0 16px;">
        ${rows
          .map(
            ([label, value]) => `<tr>
          <td style="padding: 4px 12px 4px 0; font-size: 14px; line-height: 20px; color: #71717a; vertical-align: top; white-space: nowrap;">${escapeHtml(label)}</td>
          <td style="padding: 4px 0; font-size: 14px; line-height: 20px; color: #18181b; font-weight: 600;">${value}</td>
        </tr>`,
          )
          .join('')}
      </table>`;
}

// "N.° 123" or "N.° 123 y N.° 456" (a combined payment has one per method).
export function operationsText(operations: string[]) {
  if (operations.length === 0) return 'sin número de operación';
  const numbered = operations.map((operation) => `N.° ${operation}`);
  return numbered.length === 1
    ? numbered[0]
    : `${numbered.slice(0, -1).join(', ')} y ${numbered[numbered.length - 1]}`;
}

export function withdrawalReceiptEmail({
  name,
  organizerName,
  withdrawal,
}: {
  name: string;
  organizerName: string;
  withdrawal: WithdrawalForMail;
}): { subject: string; html: string; text: string } {
  const { code, eventName, tickets } = withdrawal;
  const amount = formatPesos(withdrawal.amount);
  const intro = `Anulamos tu compra para ${eventName}: sus entradas ya no sirven para entrar.`;
  const refund = `${organizerName} organiza el evento y tiene que devolverte ${amount}, el total que pagaste con el cargo de servicio incluido, por Mercado Pago y al mismo medio de pago, dentro de los 5 días corridos y antes del evento. Según tu banco o tarjeta, puede tardar unos días más en verse.`;
  const help = `Si la devolución no llega en ese plazo, escribinos a ${SUPPORT_EMAIL} con este código.`;

  const html = layout({
    preheader: escapeHtml(`Código ${code}. ${intro}`),
    content: `
      <h1 style="${STYLES.title}">Recibimos tu arrepentimiento</h1>
      <p style="${STYLES.paragraph}">Hola, ${escapeHtml(name)}. ${escapeHtml(intro)}</p>
      ${CODE_BOX('Código de tu pedido', code)}
      ${detailsHtml([
        ['Entradas', tickets.map(escapeHtml).join('<br>')],
        ['A devolver', escapeHtml(amount)],
      ])}
      <p style="${STYLES.paragraph}">${escapeHtml(refund)}</p>
      <p style="${STYLES.note}">Si la devolución no llega en ese plazo, escribinos a <a href="mailto:${SUPPORT_EMAIL}" style="${STYLES.link}">${SUPPORT_EMAIL}</a> con este código.</p>`,
  });

  const text = [
    `Hola, ${name}.`,
    intro,
    `Código de tu pedido: ${code}`,
    [...tickets, `A devolver: ${amount}`].join('\n'),
    refund,
    help,
    TEXT_FOOTER,
  ].join('\n\n');

  return {
    subject: `Recibimos tu arrepentimiento (código ${code})`,
    html,
    text,
  };
}

export function withdrawalNoticeEmail({
  name,
  buyer,
  operations,
  eventUrl,
  withdrawal,
}: {
  name: string;
  buyer: { name: string; email: string };
  // Mercado Pago payment ids to refund.
  operations: string[];
  eventUrl: string;
  withdrawal: WithdrawalForMail;
}): { subject: string; html: string; text: string } {
  const { code, eventName, tickets } = withdrawal;
  const amount = formatPesos(withdrawal.amount);
  const intro = `${buyer.name} se arrepintió de su compra para ${eventName}. Sus entradas ya están anuladas y los lugares volvieron a la venta.`;
  const operationText = operationsText(operations);
  const after =
    'Cuando Mercado Pago registre la devolución, la vas a ver en Arrepentimientos, en el detalle del evento.';

  const html = layout({
    preheader: escapeHtml(`${WITHDRAWAL_REFUND_INSTRUCTION} ${intro}`),
    content: `
      <h1 style="${STYLES.title}">Arrepentimiento de una compra</h1>
      <p style="${STYLES.paragraph}">Hola, ${escapeHtml(name)}. ${escapeHtml(intro)}</p>
      ${detailsHtml([
        ['Comprador', escapeHtml(buyer.name)],
        ['Correo', escapeHtml(buyer.email)],
        ['Entradas', tickets.map(escapeHtml).join('<br>')],
        ['A devolver', escapeHtml(amount)],
        ['Código', escapeHtml(code)],
        ['Operación de Mercado Pago', escapeHtml(operationText)],
      ])}
      <p style="${STYLES.paragraph}"><strong>${escapeHtml(WITHDRAWAL_REFUND_INSTRUCTION)}</strong></p>
      <p style="${STYLES.note}">${escapeHtml(after)}</p>
      ${button('Ver el evento', eventUrl)}`,
  });

  const text = [
    `Hola, ${name}.`,
    intro,
    [
      `Comprador: ${buyer.name}`,
      `Correo: ${buyer.email}`,
      `Entradas: ${tickets.join(', ')}`,
      `A devolver: ${amount}`,
      `Código: ${code}`,
      `Operación de Mercado Pago: ${operationText}`,
    ].join('\n'),
    WITHDRAWAL_REFUND_INSTRUCTION,
    `${after}\n${eventUrl}`,
    TEXT_FOOTER,
  ].join('\n\n');

  return {
    subject: `Arrepentimiento de una compra de ${eventName}`,
    html,
    text,
  };
}
