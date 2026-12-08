export type BatchSaleStatus =
  | 'HIDDEN'
  | 'UPCOMING'
  | 'ON_SALE'
  | 'SOLD_OUT'
  | 'ENDED';

type SaleWindow = { publishAt: string | null; closeAt: string | null };

type BatchForStatus = SaleWindow & {
  isVisible: boolean;
  ticketTypes: {
    stock: number;
    sold?: number;
    reserved?: number;
    removedFromSaleAt?: string | null;
  }[];
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const BATCH_STATUS_BADGES: Record<
  BatchSaleStatus,
  { label: string; className: string }
> = {
  HIDDEN: { label: 'Oculta', className: 'bg-white/10 text-neutral-400' },
  UPCOMING: {
    label: 'Próximamente',
    className: 'bg-indigo-500/10 text-indigo-300',
  },
  ON_SALE: {
    label: 'A la venta',
    className: 'bg-emerald-500/10 text-emerald-400',
  },
  SOLD_OUT: { label: 'Agotada', className: 'bg-amber-500/10 text-amber-400' },
  ENDED: { label: 'Finalizada', className: 'bg-red-500/10 text-red-400' },
};

// Espejo del cálculo del backend (src/events/batch-sale-status.ts) para mostrar
// el estado mientras se edita; lo que se vende lo decide el backend. El editor
// no conoce el fin del evento: una tanda sin fin de venta se ve a la venta.
export function getBatchSaleStatus(
  batch: BatchForStatus,
  now: Date,
): BatchSaleStatus {
  if (!batch.isVisible) return 'HIDDEN';
  if (batch.closeAt && now >= new Date(batch.closeAt)) return 'ENDED';
  // Con todas sus entradas fuera de venta, la tanda no vende más.
  const onSale = batch.ticketTypes.filter(
    ({ removedFromSaleAt }) => !removedFromSaleAt,
  );
  if (batch.ticketTypes.length > 0 && onSale.length === 0) return 'ENDED';
  if (batch.publishAt && now < new Date(batch.publishAt)) return 'UPCOMING';
  const hasAvailable = onSale.some(
    ({ stock, sold = 0, reserved = 0 }) => stock - sold - reserved > 0,
  );
  return hasAvailable ? 'ON_SALE' : 'SOLD_OUT';
}

export type BatchSaleAction = 'END' | 'REOPEN' | 'HIDE' | 'SHOW';

// Acciones que se aplican en el momento sobre una tanda guardada (el backend
// decide: src/events/batch-sale-action.ts). Antes de que empiece el evento,
// ocultar y mostrar se cambian en el formulario; en curso es la única forma.
export function getBatchSaleActions(
  batch: Pick<BatchForStatus, 'isVisible' | 'closeAt'>,
  now: Date,
  eventInProgress: boolean,
): BatchSaleAction[] {
  const ended = batch.closeAt !== null && new Date(batch.closeAt) <= now;
  const sale: BatchSaleAction = ended ? 'REOPEN' : 'END';
  if (!eventInProgress) return [sale];
  return [sale, batch.isVisible ? 'HIDE' : 'SHOW'];
}

export function defaultSaleStart(now: Date): string {
  return new Date(now.getTime() + HOUR_MS).toISOString();
}

export function defaultSaleEnd(publishAt: string | null, now: Date): string {
  const start = publishAt ? new Date(publishAt) : now;
  const base = start > now ? start : now;
  return new Date(base.getTime() + DAY_MS).toISOString();
}

type WindowErrors = { publishAt?: string; closeAt?: string };

// Espejo de assertBatchWindows (backend/src/events/events.service.ts): la venta
// termina a más tardar con el evento y empieza antes de terminar. Un fin de
// venta pasado vale (finaliza la tanda); un inicio pasado solo si ya estaba
// guardado así.
export function getBatchWindowErrors(
  batch: SaleWindow,
  {
    eventEnd,
    now,
    savedPublishAt,
  }: { eventEnd: Date | null; now: Date; savedPublishAt?: string | null },
): WindowErrors {
  const publishAt = batch.publishAt ? new Date(batch.publishAt) : null;
  const closeAt = batch.closeAt ? new Date(batch.closeAt) : null;
  const errors: WindowErrors = {};
  if (closeAt && eventEnd && closeAt > eventEnd) {
    errors.closeAt = 'No puede ser después del fin del evento';
  }
  const saleEnd = closeAt ?? eventEnd;
  const keepsSavedStart =
    savedPublishAt !== undefined &&
    (savedPublishAt ? new Date(savedPublishAt).getTime() : null) ===
      (publishAt?.getTime() ?? null);
  if (publishAt && saleEnd && publishAt >= saleEnd) {
    errors.publishAt = closeAt
      ? 'Tiene que ser anterior al fin de venta'
      : 'Tiene que ser anterior al fin del evento';
  } else if (publishAt && publishAt < now && !keepsSavedStart) {
    errors.publishAt = 'Esta fecha ya pasó';
  }
  return errors;
}

// Un fin de venta elegido que ya pasó finaliza la tanda al guardar.
export function saleEndsOnSave(
  batch: Pick<SaleWindow, 'closeAt'>,
  savedCloseAt: string | null | undefined,
  now: Date,
): boolean {
  return (
    batch.closeAt !== null &&
    batch.closeAt !== savedCloseAt &&
    new Date(batch.closeAt) <= now
  );
}

type NamedWindow = SaleWindow & { name: string; isVisible: boolean };

// Pares de tandas visibles que se venden a la vez desde ahora. Están
// permitidas (el organizador decide), pero conviene avisarlo.
export function getSimultaneousBatches(
  batches: NamedWindow[],
  eventEnd: Date,
  now: Date,
): [string, string][] {
  const windows = batches
    .filter((batch) => batch.isVisible)
    .map((batch) => ({
      name: batch.name,
      start: batch.publishAt ? new Date(batch.publishAt) : now,
      end: batch.closeAt ? new Date(batch.closeAt) : eventEnd,
    }));
  const pairs: [string, string][] = [];
  windows.forEach((a, i) => {
    for (const b of windows.slice(i + 1)) {
      const start = a.start > b.start ? a.start : b.start;
      const end = a.end < b.end ? a.end : b.end;
      const overlapStart = start > now ? start : now;
      if (overlapStart < end) pairs.push([a.name, b.name]);
    }
  });
  return pairs;
}

// Nombres que usan dos o más tandas del evento, sin distinguir mayúsculas ni
// espacios de más, escritos como la primera que lo usa. Está permitido, pero
// en el panel, el historial y la página del evento se confunden.
export function getRepeatedBatchNames(
  batches: { name: string }[],
): { name: string; count: number }[] {
  const byKey = new Map<string, { name: string; count: number }>();
  for (const { name } of batches) {
    const key = name.trim().toLocaleLowerCase('es');
    if (!key) continue;
    const seen = byKey.get(key);
    if (seen) seen.count += 1;
    else byKey.set(key, { name: name.trim(), count: 1 });
  }
  return [...byKey.values()].filter(({ count }) => count > 1);
}
