import { Undo2 } from 'lucide-react';
import { formatCurrency, formatDayMonthTime } from '@/utils/format';
import type { PurchaseWithdrawal } from './types';

const STATUS = {
  pending: {
    label: 'Falta devolver',
    className: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
  },
  refunded: {
    label: 'Devuelta',
    className: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
  },
};

const ticketCount = (count: number) =>
  count === 1 ? '1 entrada' : `${count} entradas`;

// Compras de las que el comprador se arrepintió, para hacer la devolución
// total desde Mercado Pago. Llega con las ventas: sin arrepentimientos no se
// muestra, y si no se pudo cargar, lo dice.
export default function Withdrawals({
  withdrawals,
}: {
  withdrawals: PurchaseWithdrawal[] | null;
}) {
  if (withdrawals?.length === 0) return null;

  return (
    <section aria-label="Arrepentimientos" className="space-y-4">
      <h2 className="text-xl font-bold flex items-center gap-2">
        <Undo2 className="w-5 h-5 text-amber-400" /> Arrepentimientos
      </h2>

      {withdrawals === null ? (
        <p className="text-sm text-neutral-400">
          No pudimos cargar los arrepentimientos.
        </p>
      ) : (
        <>
          <p className="text-sm text-neutral-400">
            Hacé una devolución total desde Mercado Pago dentro de los 5 días de
            cada pedido. Cuando Mercado Pago la registre, figura como devuelta.
          </p>
          <ul className="bg-neutral-900 border border-white/5 rounded-2xl divide-y divide-white/5">
            {withdrawals.map((withdrawal) => {
              const status = withdrawal.refundedAt
                ? STATUS.refunded
                : STATUS.pending;
              return (
                <li
                  key={withdrawal.id}
                  aria-label={`Arrepentimiento ${withdrawal.code}`}
                  className="px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3"
                >
                  <div className="flex-1 min-w-0 space-y-1">
                    <p className="text-sm font-medium text-white truncate">
                      {withdrawal.buyer.name}
                    </p>
                    <a
                      href={`mailto:${withdrawal.buyer.email}`}
                      className="block text-xs text-indigo-400 hover:text-indigo-300 break-all"
                    >
                      {withdrawal.buyer.email}
                    </a>
                    <p className="text-xs text-neutral-500">
                      <span className="font-mono text-neutral-300">
                        {withdrawal.code}
                      </span>{' '}
                      · {ticketCount(withdrawal.tickets)} ·{' '}
                      {formatDayMonthTime(withdrawal.createdAt)}
                    </p>
                    <p className="text-xs text-neutral-500">
                      Operación de Mercado Pago:{' '}
                      {withdrawal.operations.length > 0
                        ? withdrawal.operations
                            .map((operation) => `N.° ${operation}`)
                            .join(', ')
                        : 'sin número'}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 sm:justify-end">
                    <span className="text-sm font-semibold text-white tabular-nums">
                      {formatCurrency(withdrawal.amount)}
                    </span>
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${status.className}`}
                    >
                      {status.label}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
