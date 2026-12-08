'use client';

import { useId, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import Modal from '@/components/ui/Modal';
import { apiFetch } from '@/utils/api';
import { getApiErrorMessage } from '@/utils/api-error';
import toast from '@/utils/toast';

const INPUT_CLASS =
  'w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-white placeholder-neutral-500 focus:outline-none focus:border-indigo-500/50';

const TONES = {
  danger: {
    icon: 'text-red-400',
    button: 'bg-red-600 hover:bg-red-500',
  },
  safe: {
    icon: 'text-indigo-400',
    button: 'bg-indigo-600 hover:bg-indigo-500',
  },
} as const;

export const MIN_REASON_LENGTH = 3;
export const MAX_REASON_LENGTH = 300;

// Una acción del panel ADMIN sobre un registro: lo que pasa, y con qué se
// confirma. Lo que le quita algo a alguien pide un motivo (solo lo ve NeoPass)
// y la contraseña de la cuenta ADMIN.
export interface AdminAction {
  title: string;
  icon: LucideIcon;
  tone: keyof typeof TONES;
  points: string[];
  confirmLabel: string;
  busyLabel: string;
  withReasonAndPassword: boolean;
  path: string;
  body?: object;
  success: string;
  failure: string;
  // Si la ruta tiene tope (429). El throttler responde en inglés.
  tooMany?: string;
  // Lo que cambia en la tarjeta cuando sale bien, sin volver a pedir la lista.
  onDone: (sent: { reason: string }) => void;
}

export default function AdminActionModal({
  action,
  onClose,
}: {
  action: AdminAction;
  onClose: () => void;
}) {
  const ids = useId();
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const tone = TONES[action.tone];
  const Icon = action.icon;
  const ready =
    !action.withReasonAndPassword ||
    (reason.trim().length >= MIN_REASON_LENGTH && password.length > 0);

  const confirm = async () => {
    setBusy(true);
    try {
      const sent = { reason: reason.trim() };
      const res = await apiFetch(action.path, {
        method: 'POST',
        body: JSON.stringify({
          ...action.body,
          ...(action.withReasonAndPassword ? { ...sent, password } : {}),
        }),
      });
      if (res.ok) {
        toast.success(action.success);
        action.onDone(sent);
        onClose();
        return;
      }
      toast.error(
        res.status === 429
          ? (action.tooMany ??
              'Llegaste al tope por ahora. Probá de nuevo en un rato.')
          : getApiErrorMessage(
              await res.json().catch(() => null),
              action.failure,
            ),
      );
    } catch {
      toast.error('Error de conexión');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      labelledBy={`${ids}-title`}
      className="bg-neutral-900 border border-white/10 rounded-3xl w-full max-w-lg shadow-2xl max-h-[85vh] overflow-y-auto overscroll-contain p-6 space-y-5"
    >
      <div className="flex items-start gap-3">
        <Icon className={`w-6 h-6 shrink-0 mt-0.5 ${tone.icon}`} />
        <h2
          id={`${ids}-title`}
          className="font-outfit text-xl font-bold text-white break-words"
        >
          {action.title}
        </h2>
      </div>

      <ul className="space-y-2 text-sm text-neutral-300 list-disc pl-5">
        {action.points.map((point) => (
          <li key={point} className="break-words">
            {point}
          </li>
        ))}
      </ul>

      {action.withReasonAndPassword && (
        <div className="space-y-4">
          <div>
            <label
              htmlFor={`${ids}-reason`}
              className="block text-sm font-medium text-neutral-300 mb-2"
            >
              Motivo (solo lo ve NeoPass)
            </label>
            <textarea
              id={`${ids}-reason`}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={MAX_REASON_LENGTH}
              rows={3}
              className={`${INPUT_CLASS} resize-none`}
            />
          </div>
          <div>
            <label
              htmlFor={`${ids}-password`}
              className="block text-sm font-medium text-neutral-300 mb-2"
            >
              Tu contraseña
            </label>
            <input
              id={`${ids}-password`}
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              className={INPUT_CLASS}
            />
          </div>
        </div>
      )}

      <div className="flex gap-3">
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          className="flex-1 py-3 rounded-xl bg-white/5 hover:bg-white/10 text-white font-medium transition-colors disabled:opacity-50"
        >
          Cancelar
        </button>
        <button
          type="button"
          onClick={confirm}
          disabled={!ready || busy}
          className={`flex-1 py-3 rounded-xl text-white font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${tone.button}`}
        >
          {busy ? action.busyLabel : action.confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
