'use client';

import { useState } from 'react';
import Link from 'next/link';
import { UserCheck, UserX } from 'lucide-react';
import Avatar from '@/components/account/Avatar';
import { useAdminList } from '@/hooks/useAdminList';
import {
  accessText,
  adminPanelUrl,
  formatDate,
  holdingsText,
  roleLabel,
} from '@/utils/admin-panel';
import { formatDayMonthTime } from '@/utils/format';
import AdminActionModal, { type AdminAction } from './AdminActionModal';
import AdminListView, { ADMIN_ACTION } from './AdminListView';
import type { AdminUser } from './types';

type UpdateUser = (changes: Partial<AdminUser>) => void;

function Detail({ label, children }: { label: string; children: string }) {
  return (
    <>
      <dt className="text-neutral-500">{label}</dt>
      <dd className="text-neutral-200 break-words min-w-0">{children}</dd>
    </>
  );
}

// Suspender solo bloquea la cuenta: sus entradas y sus eventos siguen igual.
function suspendAction(user: AdminUser, update: UpdateUser): AdminAction {
  return {
    title: `Suspender la cuenta de ${user.name}`,
    icon: UserX,
    tone: 'danger',
    points: [
      'No puede entrar más, ni con contraseña ni con Google.',
      'Si tiene la sesión abierta, se le corta en el próximo clic.',
      'Sus entradas siguen valiendo y sus eventos siguen como están.',
      'La podés reactivar cuando quieras.',
    ],
    confirmLabel: 'Suspender',
    busyLabel: 'Suspendiendo...',
    withReasonAndPassword: true,
    path: `/admin/users/${user.id}/suspend`,
    success: 'Cuenta suspendida',
    failure: 'No pudimos suspender la cuenta',
    onDone: ({ reason }) =>
      update({ suspension: { at: new Date().toISOString(), reason } }),
  };
}

function reactivateAction(user: AdminUser, update: UpdateUser): AdminAction {
  return {
    title: `Reactivar la cuenta de ${user.name}`,
    icon: UserCheck,
    tone: 'safe',
    points: ['Vuelve a entrar como siempre.'],
    confirmLabel: 'Reactivar',
    busyLabel: 'Reactivando...',
    withReasonAndPassword: false,
    path: `/admin/users/${user.id}/reactivate`,
    success: 'Cuenta reactivada',
    failure: 'No pudimos reactivar la cuenta',
    onDone: () => update({ suspension: null }),
  };
}

function AdminUserCard({
  user,
  onSuspend,
  onReactivate,
}: {
  user: AdminUser;
  onSuspend: () => void;
  onReactivate: () => void;
}) {
  const { suspension } = user;

  return (
    <article
      aria-label={`Cuenta de ${user.email}`}
      className="bg-neutral-900 border border-white/5 rounded-3xl p-5 space-y-4"
    >
      <div className="flex items-start gap-3 min-w-0">
        <Avatar user={user} size="sm" />
        <div className="min-w-0">
          <h3 className="font-outfit text-lg font-bold text-white break-words">
            {user.name}
          </h3>
          <p className="text-sm text-neutral-400 break-words">{user.email}</p>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <span className="px-2.5 py-1 text-[10px] font-semibold rounded-md uppercase bg-white/5 text-neutral-300">
              {roleLabel(user.role)}
            </span>
            {suspension && (
              <span className="px-2.5 py-1 text-[10px] font-semibold rounded-md bg-red-500/10 text-red-400">
                SUSPENDIDA
              </span>
            )}
            {!user.emailVerified && (
              <span className="px-2.5 py-1 text-[10px] font-semibold rounded-md bg-amber-500/10 text-amber-400">
                CORREO SIN CONFIRMAR
              </span>
            )}
          </div>
        </div>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        <Detail label="Entra con">{accessText(user)}</Detail>
        {user.companyName && (
          <Detail label="Productora">{user.companyName}</Detail>
        )}
        {user.phone && <Detail label="Teléfono">{user.phone}</Detail>}
        {user.role === 'ORGANIZER' && (
          <Detail label="Mercado Pago">
            {user.hasLinkedMp ? 'Vinculado' : 'Sin vincular'}
          </Detail>
        )}
        <Detail label="Alta">{formatDate(user.createdAt)}</Detail>
        <Detail label="Tiene">{holdingsText(user)}</Detail>
        {suspension && (
          <Detail label="Suspendida">
            {`El ${formatDayMonthTime(suspension.at)} · ${suspension.reason}`}
          </Detail>
        )}
      </dl>

      <div className="flex flex-wrap gap-2">
        {user.eventCount > 0 && (
          <Link
            href={adminPanelUrl('eventos', user.email)}
            className={`${ADMIN_ACTION} bg-white/5 hover:bg-white/10 text-white`}
          >
            Ver sus eventos
          </Link>
        )}
        {user.ticketCount > 0 && (
          <Link
            href={adminPanelUrl('tickets', user.email)}
            className={`${ADMIN_ACTION} bg-white/5 hover:bg-white/10 text-white`}
          >
            Ver sus entradas
          </Link>
        )}
        {suspension ? (
          <button
            type="button"
            aria-label={`Reactivar la cuenta de ${user.email}`}
            onClick={onReactivate}
            className={`${ADMIN_ACTION} bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300`}
          >
            Reactivar
          </button>
        ) : (
          user.role !== 'ADMIN' && (
            <button
              type="button"
              aria-label={`Suspender la cuenta de ${user.email}`}
              onClick={onSuspend}
              className={`${ADMIN_ACTION} bg-red-500/10 hover:bg-red-500/20 text-red-400`}
            >
              Suspender
            </button>
          )
        )}
      </div>
    </article>
  );
}

// Soporte de cuentas: buscar una por correo o nombre, ver cómo entra y qué
// tiene, ir a sus eventos o entradas, y suspenderla o reactivarla.
export default function AdminUsers({
  search,
  onSearch,
}: {
  search: string;
  onSearch: (q: string) => void;
}) {
  const list = useAdminList<AdminUser>('/admin/users', search);
  const [action, setAction] = useState<AdminAction | null>(null);
  const updater = (user: AdminUser) => (changes: Partial<AdminUser>) =>
    list.updateItem(user.id, changes);

  return (
    <section aria-labelledby="admin-users-title" className="space-y-6">
      <div>
        <h2 id="admin-users-title" className="sr-only">
          Usuarios
        </h2>
        <p className="text-sm text-neutral-400">
          Buscá una cuenta por su correo o su nombre.
        </p>
      </div>

      <AdminListView
        list={list}
        search={search}
        onSearch={onSearch}
        searchLabel="Buscar por correo o nombre"
        searchPlaceholder="Correo o nombre"
        texts={{
          loading: 'Cargando cuentas...',
          failed: 'No pudimos cargar las cuentas.',
          empty: 'Todavía no hay cuentas.',
          noMatches: 'No hay cuentas que coincidan con la búsqueda.',
        }}
        pagerLabel="Páginas de cuentas"
        renderItem={(user) => (
          <AdminUserCard
            user={user}
            onSuspend={() => setAction(suspendAction(user, updater(user)))}
            onReactivate={() =>
              setAction(reactivateAction(user, updater(user)))
            }
          />
        )}
      />

      {action && (
        <AdminActionModal action={action} onClose={() => setAction(null)} />
      )}
    </section>
  );
}
