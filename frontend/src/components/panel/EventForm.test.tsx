import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { apiFetch } from '@/utils/api';
import type { EventFormInput } from '@/utils/event-form';
import {
  fetchPlace,
  isMapsEnabled,
  mountLocationMap,
  searchPlaces,
} from '@/utils/google-maps';
import toast from '@/utils/toast';
import EventForm from './EventForm';

vi.mock('next/navigation', () => ({ useRouter: () => ({ back: vi.fn() }) }));
vi.mock('@/utils/api', () => ({ apiFetch: vi.fn() }));
vi.mock('@/utils/toast', () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));
// Google Maps es un servicio externo: se simula entero.
vi.mock('@/utils/google-maps', () => ({
  isMapsEnabled: vi.fn(),
  searchPlaces: vi.fn(),
  fetchPlace: vi.fn(),
  mountLocationMap: vi.fn(),
}));

const NOW = new Date('2026-10-01T12:00:00-03:00');

const saved: EventFormInput = {
  title: 'Fiesta de primavera',
  description: 'Música toda la noche',
  imageUrl: 'https://res.cloudinary.com/neopass/image/upload/v1/fiesta.jpg',
  youtubeLink: '',
  startDate: '2026-10-10T22:00',
  endDate: '2026-10-11T05:00',
  venueName: 'Club Central',
  venueAddress: 'Av. Siempre Viva 742',
  venueCity: null,
  venuePlaceId: null,
  latitude: null,
  longitude: null,
  batches: [],
};

type FormBatch = EventFormInput['batches'][number];

const general = {
  id: 't1',
  name: 'General',
  price: '5000.00',
  stock: '100',
  sold: 0,
  reserved: 0,
};

const savedBatch = (overrides: Partial<FormBatch> = {}): FormBatch => ({
  id: 'b1',
  name: 'Preventa',
  isVisible: true,
  publishAt: null,
  closeAt: null,
  publishWhenPreviousSoldOut: false,
  ticketTypes: [general],
  ...overrides,
});

const renderEdit = (batches: FormBatch[], onSubmit = vi.fn()) => {
  const values = { ...saved, batches };
  render(
    <EventForm
      mode="edit"
      rules={{ phase: 'NOT_STARTED', saved: values }}
      defaultValues={values}
      onSubmit={onSubmit}
    />,
  );
  return onSubmit;
};

describe('EventForm', () => {
  beforeEach(() => {
    // Al empezar y no al terminar: la limpieza de Testing Library corre
    // después del afterEach de este archivo y, al desmontar el test anterior,
    // React todavía corre sus efectos pendientes (como el mapa que aparece al
    // elegir un lugar). Esas llamadas no tienen que contar en este test.
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    // TandasManager carga los presets al montarse.
    vi.mocked(apiFetch).mockImplementation(async () => Response.json([]));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('avisa apenas se elige un inicio posterior al fin, sin esperar a guardar', async () => {
    render(
      <EventForm
        mode="create"
        rules={{ phase: 'NOT_STARTED' }}
        onSubmit={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('Fin'), {
      target: { value: '2026-10-10T20:00' },
    });
    fireEvent.change(screen.getByLabelText('Inicio'), {
      target: { value: '2026-10-10T22:00' },
    });

    expect(
      await screen.findByText('El fin tiene que ser posterior al inicio'),
    ).toBeInTheDocument();
  });

  it('avisa desde cuándo se pueden escanear las entradas', () => {
    render(
      <EventForm
        mode="create"
        rules={{ phase: 'NOT_STARTED' }}
        onSubmit={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        'Las entradas se pueden escanear desde 2 horas antes del inicio.',
      ),
    ).toBeInTheDocument();
  });

  it('avisa apenas se elige un inicio que ya pasó', async () => {
    render(
      <EventForm
        mode="create"
        rules={{ phase: 'NOT_STARTED' }}
        onSubmit={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('Inicio'), {
      target: { value: '2026-10-01T04:20' },
    });

    expect(
      await screen.findByText('La fecha de inicio ya pasó'),
    ).toBeInTheDocument();
  });

  it('con datos faltantes no envía y muestra cada error debajo de su campo', async () => {
    const onSubmit = vi.fn();
    render(
      <EventForm
        mode="create"
        rules={{ phase: 'NOT_STARTED' }}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /publicar/i }));

    expect(
      await screen.findByText('Poné el nombre del evento'),
    ).toBeInTheDocument();
    expect(screen.getByText('Subí el flyer del evento')).toBeInTheDocument();
    expect(screen.getByText('Elegí la fecha de inicio')).toBeInTheDocument();
    expect(screen.getByText('Poné la dirección')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('envía el evento con las fechas en ISO y precio y stock como números', async () => {
    const onSubmit = renderEdit([savedBatch()]);

    fireEvent.change(screen.getByLabelText('Nombre del evento'), {
      target: { value: 'Fiesta de verano' },
    });
    fireEvent.click(screen.getByRole('button', { name: /guardar/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      title: 'Fiesta de verano',
      description: 'Música toda la noche',
      imageUrl: saved.imageUrl,
      youtubeLink: null,
      startDate: '2026-10-11T01:00:00.000Z',
      endDate: '2026-10-11T08:00:00.000Z',
      venueName: 'Club Central',
      venueAddress: 'Av. Siempre Viva 742',
      venueCity: null,
      venuePlaceId: null,
      latitude: null,
      longitude: null,
      batches: [
        {
          ...savedBatch(),
          ticketTypes: [{ ...general, price: 5000, stock: 100 }],
        },
      ],
    });
  });

  it('marca el fin de venta posterior al evento apenas se elige', async () => {
    renderEdit([savedBatch()]);

    fireEvent.click(screen.getByLabelText('Venta hasta'));
    fireEvent.change(screen.getByLabelText('Fecha de fin de venta'), {
      target: { value: '2026-10-12T00:00' },
    });

    expect(
      await screen.findByText('No puede ser después del fin del evento'),
    ).toBeInTheDocument();
  });

  it('al acortar el evento revisa de nuevo las fechas de venta de las tandas', async () => {
    renderEdit([savedBatch({ closeAt: '2026-10-11T05:00:00.000Z' })]);

    fireEvent.change(screen.getByLabelText('Fin'), {
      target: { value: '2026-10-11T01:00' },
    });

    expect(
      await screen.findByText('No puede ser después del fin del evento'),
    ).toBeInTheDocument();
  });

  it('avisa si dos tandas visibles se venden al mismo tiempo', () => {
    renderEdit([
      savedBatch(),
      savedBatch({ id: 'b2', name: 'General', ticketTypes: [] }),
    ]);

    expect(
      screen.getByText(/"Preventa" y "General" se venden al mismo tiempo/),
    ).toBeInTheDocument();
  });

  it('con errores en las tandas no envía y los muestra en la entrada', async () => {
    const onSubmit = renderEdit([
      savedBatch({ ticketTypes: [{ ...general, price: '' }] }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: /guardar/i }));

    expect(
      await screen.findByText('Poné el precio (0 si es gratis)'),
    ).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('agregar una entrada a una tanda no cambia las otras', () => {
    renderEdit([
      savedBatch(),
      savedBatch({ id: 'b2', name: 'General', isVisible: false }),
    ]);
    const first = screen.getByRole('region', { name: 'Tanda 1' });
    const second = screen.getByRole('region', { name: 'Tanda 2' });

    fireEvent.click(
      within(first).getByRole('button', { name: /ticket nuevo/i }),
    );

    expect(
      within(first).getAllByPlaceholderText('Nombre de la entrada'),
    ).toHaveLength(2);
    expect(
      within(second).getAllByPlaceholderText('Nombre de la entrada'),
    ).toHaveLength(1);
  });

  const renderInProgress = (batches: FormBatch[] = []) => {
    const started = { ...saved, startDate: '2026-10-01T10:00', batches };
    render(
      <EventForm
        mode="edit"
        eventId="e1"
        rules={{ phase: 'IN_PROGRESS', saved: started }}
        defaultValues={started}
        onSubmit={vi.fn()}
      />,
    );
  };

  it('en curso: el inicio y el lugar quedan fijos y no se pueden agregar ni editar tandas', () => {
    renderInProgress([savedBatch()]);

    expect(screen.getByText(/el evento está en curso/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Inicio')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Nombre del lugar')).toHaveAttribute(
      'readonly',
    );
    expect(screen.getByLabelText('Dirección')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Fin')).not.toHaveAttribute('readonly');
    expect(screen.getByLabelText('Nombre de la tanda')).toBeDisabled();
    expect(screen.getByPlaceholderText('Nombre de la entrada')).toBeDisabled();
    expect(
      screen.queryByRole('button', { name: /nueva tanda/i }),
    ).not.toBeInTheDocument();
  });

  describe('co-organizador: solo puede cambiar lo que tiene permitido', () => {
    const renderAs = (
      permissions: { canEditInfo: boolean; canManageBatches: boolean },
      onSubmit = vi.fn(),
    ) => {
      const values = { ...saved, batches: [savedBatch()] };
      render(
        <EventForm
          mode="edit"
          eventId="e1"
          rules={{ phase: 'NOT_STARTED', saved: values }}
          defaultValues={values}
          permissions={permissions}
          onSubmit={onSubmit}
        />,
      );
      return onSubmit;
    };

    it('sin "Tandas y precios" las tandas quedan en solo lectura y sin acciones de venta; la info se edita y se guarda', async () => {
      const onSubmit = renderAs({ canEditInfo: true, canManageBatches: false });

      expect(
        screen.getByText(
          /las tandas y los precios los ves sin poder cambiarlos/i,
        ),
      ).toBeInTheDocument();
      expect(screen.getByLabelText('Nombre de la tanda')).toBeDisabled();
      expect(
        screen.queryByRole('button', { name: 'Finalizar venta' }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /nueva tanda/i }),
      ).not.toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('Nombre del evento'), {
        target: { value: 'Fiesta de verano' },
      });
      fireEvent.click(screen.getByRole('button', { name: /guardar/i }));

      await waitFor(() => expect(onSubmit).toHaveBeenCalled());
      expect(onSubmit.mock.calls[0][0]).toMatchObject({
        title: 'Fiesta de verano',
      });
    });

    it('sin "Editar la info" esos campos quedan en solo lectura y las tandas se pueden manejar', () => {
      renderAs({ canEditInfo: false, canManageBatches: true });

      expect(
        screen.getByText(/la info del evento la ves sin poder cambiarla/i),
      ).toBeInTheDocument();
      expect(screen.getByLabelText('Nombre del evento')).toBeDisabled();
      expect(screen.getByLabelText('Inicio')).toBeDisabled();
      expect(screen.getByLabelText('Nombre del lugar')).toBeDisabled();
      expect(screen.getByLabelText('Nombre de la tanda')).toBeEnabled();
      expect(
        screen.getByRole('button', { name: 'Finalizar venta' }),
      ).toBeInTheDocument();
    });

    it('sin ninguno de los dos todo queda en solo lectura y no hay botón para guardar', () => {
      renderAs({ canEditInfo: false, canManageBatches: false });

      expect(screen.getByLabelText('Nombre del evento')).toBeDisabled();
      expect(screen.getByLabelText('Nombre de la tanda')).toBeDisabled();
      expect(
        screen.queryByRole('button', { name: /guardar/i }),
      ).not.toBeInTheDocument();
    });
  });

  describe('acciones de venta de una tanda', () => {
    const SALE_PATH = '/events/e1/batches/b1/sale';
    const ENDED_AT = '2026-10-01T15:00:00.000Z';

    const renderSaved = (batches: FormBatch[], onSubmit = vi.fn()) => {
      const values = { ...saved, batches };
      render(
        <EventForm
          mode="edit"
          eventId="e1"
          rules={{ phase: 'NOT_STARTED', saved: values }}
          defaultValues={values}
          onSubmit={onSubmit}
        />,
      );
      return onSubmit;
    };

    // El servidor responde cómo quedó la tanda.
    const serverAnswers = (answer: Response) =>
      vi
        .mocked(apiFetch)
        .mockImplementation(async (path) =>
          path.endsWith('/sale') ? answer : Response.json([]),
        );

    const saleCalls = () =>
      vi.mocked(apiFetch).mock.calls.filter(([path]) => path.endsWith('/sale'));

    const confirm = (name: RegExp) =>
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name }),
      );

    it('finalizar la venta pide confirmación, y cancelar no cambia nada', () => {
      renderSaved([savedBatch()]);

      fireEvent.click(screen.getByRole('button', { name: 'Finalizar venta' }));

      const dialog = screen.getByRole('dialog');
      expect(
        within(dialog).getByText('¿Finalizar la venta de «Preventa»?'),
      ).toBeInTheDocument();
      expect(
        within(dialog).getByText(/quienes ya están pagando/i),
      ).toBeInTheDocument();

      confirm(/cancelar/i);

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(saleCalls()).toHaveLength(0);
      expect(screen.getByText('A la venta')).toBeInTheDocument();
    });

    it('al confirmar, la venta termina en el momento sin guardar el formulario', async () => {
      serverAnswers(
        Response.json({
          id: 'b1',
          isVisible: true,
          publishAt: null,
          closeAt: ENDED_AT,
        }),
      );
      const onSubmit = renderSaved([savedBatch()]);

      fireEvent.click(screen.getByRole('button', { name: 'Finalizar venta' }));
      confirm(/finalizar venta/i);

      expect(await screen.findByText('Finalizada')).toBeInTheDocument();
      expect(saleCalls()).toEqual([
        [SALE_PATH, { method: 'PUT', body: JSON.stringify({ action: 'END' }) }],
      ]);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Reabrir venta' }),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/la venta de la tanda termina al guardar/i),
      ).not.toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('guardar el formulario después conserva el fin de venta que puso el servidor', async () => {
      serverAnswers(
        Response.json({
          id: 'b1',
          isVisible: true,
          publishAt: null,
          closeAt: ENDED_AT,
        }),
      );
      const onSubmit = renderSaved([savedBatch()]);

      fireEvent.click(screen.getByRole('button', { name: 'Finalizar venta' }));
      confirm(/finalizar venta/i);
      await screen.findByText('Finalizada');
      fireEvent.click(screen.getByRole('button', { name: /guardar/i }));

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0].batches[0]).toMatchObject({
        id: 'b1',
        closeAt: ENDED_AT,
      });
    });

    it('una venta finalizada se puede reabrir', async () => {
      serverAnswers(
        Response.json({
          id: 'b1',
          isVisible: true,
          publishAt: null,
          closeAt: null,
        }),
      );
      renderSaved([savedBatch({ closeAt: '2026-10-01T10:00:00.000Z' })]);

      fireEvent.click(screen.getByRole('button', { name: 'Reabrir venta' }));
      confirm(/reabrir venta/i);

      expect(await screen.findByText('A la venta')).toBeInTheDocument();
      expect(saleCalls()[0][1]).toMatchObject({
        body: JSON.stringify({ action: 'REOPEN' }),
      });
    });

    it('si el servidor rechaza la acción muestra el motivo y la tanda queda igual', async () => {
      serverAnswers(
        Response.json(
          { message: 'Un evento finalizado no se puede editar' },
          { status: 409 },
        ),
      );
      renderSaved([savedBatch()]);

      fireEvent.click(screen.getByRole('button', { name: 'Finalizar venta' }));
      confirm(/finalizar venta/i);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Un evento finalizado no se puede editar',
        ),
      );
      expect(screen.getByText('A la venta')).toBeInTheDocument();
    });

    it('antes de que empiece el evento, ocultar se hace desde Visibilidad y no como acción', () => {
      renderSaved([savedBatch()]);

      expect(
        screen.queryByRole('button', { name: 'Ocultar tanda' }),
      ).not.toBeInTheDocument();
    });

    it('una fecha pasada escrita en "Venta hasta" sin guardar no cambia el botón', () => {
      const values = { ...saved, batches: [savedBatch()] };
      render(
        <EventForm
          mode="edit"
          eventId="e1"
          rules={{ phase: 'NOT_STARTED', saved: values }}
          defaultValues={{
            ...values,
            batches: [savedBatch({ closeAt: '2026-10-01T10:00:00.000Z' })],
          }}
          onSubmit={vi.fn()}
        />,
      );

      expect(
        screen.getByRole('button', { name: 'Finalizar venta' }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Reabrir venta' }),
      ).not.toBeInTheDocument();
    });

    it('una tanda nueva, todavía sin guardar, no tiene acciones', () => {
      renderSaved([savedBatch({ id: undefined, tempId: 'nueva' })]);

      expect(
        screen.queryByRole('button', { name: 'Finalizar venta' }),
      ).not.toBeInTheDocument();
    });

    it('con el evento en curso se puede finalizar la venta aunque la tanda esté bloqueada', async () => {
      serverAnswers(
        Response.json({
          id: 'b1',
          isVisible: true,
          publishAt: null,
          closeAt: ENDED_AT,
        }),
      );
      renderInProgress([savedBatch()]);

      const endSale = screen.getByRole('button', { name: 'Finalizar venta' });
      expect(endSale).toBeEnabled();
      fireEvent.click(endSale);
      confirm(/finalizar venta/i);

      expect(await screen.findByText('Finalizada')).toBeInTheDocument();
    });

    it('con el evento en curso se puede ocultar la tanda', async () => {
      serverAnswers(
        Response.json({
          id: 'b1',
          isVisible: false,
          publishAt: null,
          closeAt: null,
        }),
      );
      renderInProgress([savedBatch()]);

      fireEvent.click(screen.getByRole('button', { name: 'Ocultar tanda' }));
      confirm(/ocultar tanda/i);

      expect(
        await screen.findByRole('button', { name: 'Mostrar tanda' }),
      ).toBeEnabled();
      expect(saleCalls()[0][1]).toMatchObject({
        body: JSON.stringify({ action: 'HIDE' }),
      });
    });
  });

  it('avisa cuando dos tandas tienen el mismo nombre, sin impedir guardar', async () => {
    const onSubmit = renderEdit([
      savedBatch({ id: 'b1', name: 'Tanda 1' }),
      savedBatch({
        id: 'b2',
        name: 'Tanda 1',
        ticketTypes: [{ ...general, id: 't9' }],
      }),
    ]);

    expect(
      screen.getByText('Hay 2 tandas que se llaman «Tanda 1».'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /guardar/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
  });

  describe('quitar una entrada de la venta', () => {
    const REMOVE_PATH = '/events/e1/ticket-types/t2/sale';
    const REMOVED_AT = '2026-10-01T15:00:00.000Z';
    const vip = {
      id: 't2',
      name: 'VIP',
      price: '40000.00',
      stock: '8',
      sold: 8,
      reserved: 0,
    };

    const renderSaved = (batches: FormBatch[], onSubmit = vi.fn()) => {
      const values = { ...saved, batches };
      render(
        <EventForm
          mode="edit"
          eventId="e1"
          rules={{ phase: 'NOT_STARTED', saved: values }}
          defaultValues={values}
          onSubmit={onSubmit}
        />,
      );
      return onSubmit;
    };

    const serverAnswers = (answer: Response) =>
      vi
        .mocked(apiFetch)
        .mockImplementation(async (path) =>
          path.endsWith('/sale') ? answer : Response.json([]),
        );

    const removeCalls = () =>
      vi
        .mocked(apiFetch)
        .mock.calls.filter(([path]) =>
          path.startsWith('/events/e1/ticket-types'),
        );

    const row = (name: string) =>
      within(screen.getByRole('group', { name: `Entrada ${name}` }));

    const confirm = (name: RegExp) =>
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name }),
      );

    it('el tachito de una entrada con ventas ofrece quitarla de la venta, y cancelar no cambia nada', () => {
      renderSaved([savedBatch({ ticketTypes: [general, vip] })]);

      fireEvent.click(
        row('VIP').getByRole('button', { name: 'Eliminar entrada' }),
      );

      const dialog = within(screen.getByRole('dialog'));
      expect(
        dialog.getByRole('heading', { name: '¿Quitar «VIP» de la venta?' }),
      ).toBeInTheDocument();
      expect(
        dialog.getByText(/Ya tiene 8 vendidas y no se puede borrar\./),
      ).toBeInTheDocument();
      expect(dialog.getByText(/No se puede deshacer\./)).toBeInTheDocument();
      confirm(/cancelar/i);

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(removeCalls()).toHaveLength(0);
      expect(row('VIP').queryByText('Fuera de venta')).not.toBeInTheDocument();
    });

    it('al confirmar se aplica en el momento: la fila queda fuera de venta, sin tachito y sin poder editarse', async () => {
      serverAnswers(Response.json({ id: 't2', removedFromSaleAt: REMOVED_AT }));
      renderSaved([savedBatch({ ticketTypes: [general, vip] })]);

      fireEvent.click(
        row('VIP').getByRole('button', { name: 'Eliminar entrada' }),
      );
      confirm(/quitar de la venta/i);

      expect(await row('VIP').findByText('Fuera de venta')).toBeInTheDocument();
      expect(removeCalls()).toEqual([[REMOVE_PATH, { method: 'DELETE' }]]);
      expect(toast.success).toHaveBeenCalledWith('Entrada quitada de la venta');
      expect(
        row('VIP').queryByRole('button', { name: 'Eliminar entrada' }),
      ).not.toBeInTheDocument();
      expect(row('VIP').getByLabelText('Stock')).toHaveAttribute('readonly');
      expect(row('VIP').getByLabelText('Precio')).toHaveAttribute('readonly');
      expect(row('General').getByLabelText('Stock')).not.toHaveAttribute(
        'readonly',
      );
    });

    it('si el servidor lo rechaza, muestra el motivo y la fila no cambia', async () => {
      serverAnswers(
        Response.json(
          { message: 'Esa entrada ya no está a la venta' },
          { status: 409 },
        ),
      );
      renderSaved([savedBatch({ ticketTypes: [general, vip] })]);

      fireEvent.click(
        row('VIP').getByRole('button', { name: 'Eliminar entrada' }),
      );
      confirm(/quitar de la venta/i);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Esa entrada ya no está a la venta',
        ),
      );
      expect(row('VIP').queryByText('Fuera de venta')).not.toBeInTheDocument();
    });

    it('una entrada quitada de antes se ve fuera de venta y se guarda tal cual', async () => {
      const onSubmit = renderSaved([
        savedBatch({
          ticketTypes: [general, { ...vip, removedFromSaleAt: REMOVED_AT }],
        }),
      ]);

      expect(row('VIP').getByText('Fuera de venta')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /guardar/i }));

      await waitFor(() => expect(onSubmit).toHaveBeenCalled());
      const [{ batches }] = onSubmit.mock.calls[0];
      expect(batches[0].ticketTypes[1]).toMatchObject({
        id: 't2',
        name: 'VIP',
        price: 40000,
        stock: 8,
      });
    });

    it('el tachito de una entrada sin ventas la borra del formulario como siempre', () => {
      renderSaved([savedBatch({ ticketTypes: [general, vip] })]);

      fireEvent.click(
        row('General').getByRole('button', { name: 'Eliminar entrada' }),
      );

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(
        screen.queryByRole('group', { name: 'Entrada General' }),
      ).not.toBeInTheDocument();
    });

    it('con el evento en curso el tachito sigue activo y ofrece quitarla, aunque no tenga ventas', () => {
      const started = {
        ...saved,
        startDate: '2026-10-01T10:00',
        batches: [savedBatch()],
      };
      render(
        <EventForm
          mode="edit"
          eventId="e1"
          rules={{ phase: 'IN_PROGRESS', saved: started }}
          defaultValues={started}
          onSubmit={vi.fn()}
        />,
      );

      const trash = row('General').getByRole('button', {
        name: 'Eliminar entrada',
      });
      expect(trash).toBeEnabled();
      fireEvent.click(trash);

      const dialog = within(screen.getByRole('dialog'));
      expect(
        dialog.getByRole('heading', { name: '¿Quitar «General» de la venta?' }),
      ).toBeInTheDocument();
      expect(dialog.queryByText(/no se puede borrar/)).not.toBeInTheDocument();
    });

    it('el tachito de una tanda con ventas ofrece finalizar su venta', () => {
      renderSaved([savedBatch({ ticketTypes: [general, vip] })]);

      fireEvent.click(screen.getByRole('button', { name: 'Eliminar tanda' }));

      const dialog = within(screen.getByRole('dialog'));
      expect(
        dialog.getByRole('heading', {
          name: '¿Finalizar la venta de «Preventa»?',
        }),
      ).toBeInTheDocument();
      expect(
        dialog.getByText(/Tiene ventas y no se puede borrar\./),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('group', { name: 'Entrada VIP' }),
      ).toBeInTheDocument();
    });

    it('una tanda con todas sus entradas fuera de venta se ve finalizada', () => {
      renderSaved([
        savedBatch({
          ticketTypes: [{ ...vip, removedFromSaleAt: REMOVED_AT }],
        }),
      ]);

      expect(screen.getByText('Finalizada')).toBeInTheDocument();
    });
  });

  describe('ubicación en el mapa', () => {
    const OBELISCO = { latitude: -34.6037389, longitude: -58.3815704 };
    const SUGGESTION = {
      id: 'lugar-1',
      mainText: 'Teatro Gran Rex',
      secondaryText: 'Av. Corrientes, Buenos Aires',
    };
    const PLACE = {
      placeId: 'ChIJ-gran-rex',
      address: 'Av. Corrientes 857, C1043 Buenos Aires, Argentina',
      city: 'Buenos Aires',
      ...OBELISCO,
    };
    // Guardado con un lugar elegido de la lista de Google.
    const LOCATED = {
      ...saved,
      venueCity: 'Buenos Aires',
      venuePlaceId: 'ChIJ-gran-rex',
      ...OBELISCO,
    };
    // Guardado con un punto marcado a mano.
    const CUSTOM = { ...LOCATED, venuePlaceId: null };
    const mapControls = {
      setCenter: vi.fn(),
      setAdjustable: vi.fn(),
      destroy: vi.fn(),
    };

    beforeEach(() => {
      vi.mocked(isMapsEnabled).mockReturnValue(true);
      vi.mocked(searchPlaces).mockResolvedValue([SUGGESTION]);
      vi.mocked(fetchPlace).mockResolvedValue(PLACE);
      vi.mocked(mountLocationMap).mockResolvedValue(mapControls);
    });

    const mountedMap = async () => {
      await waitFor(() => expect(mountLocationMap).toHaveBeenCalled());
      const [, center, options] = vi.mocked(mountLocationMap).mock.calls[0];
      return { center, ...options };
    };

    const renderWith = (
      values: EventFormInput,
      phase: 'NOT_STARTED' | 'IN_PROGRESS' = 'NOT_STARTED',
    ) => {
      const onSubmit = vi.fn();
      render(
        <EventForm
          mode="edit"
          eventId="e1"
          rules={{ phase, saved: values }}
          defaultValues={values}
          onSubmit={onSubmit}
        />,
      );
      return onSubmit;
    };

    const typeAddress = (text: string) =>
      fireEvent.change(screen.getByLabelText('Dirección'), {
        target: { value: text },
      });

    const submitted = async (onSubmit: ReturnType<typeof vi.fn>) => {
      fireEvent.click(screen.getByRole('button', { name: /guardar/i }));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      return onSubmit.mock.calls[0][0] as Record<string, unknown>;
    };

    it('al escribir la dirección ofrece los lugares que encuentra Google', async () => {
      renderWith(saved);

      typeAddress('Gran Rex');

      const option = await screen.findByRole('option', {
        name: /Teatro Gran Rex/,
      });
      expect(option).toHaveTextContent('Av. Corrientes, Buenos Aires');
      expect(searchPlaces).toHaveBeenCalledWith('Gran Rex');
      expect(screen.getByText('Google Maps')).toBeInTheDocument();
    });

    it('elegir un lugar completa la dirección y la ciudad, y el evento se guarda con su ubicación', async () => {
      const onSubmit = renderWith(saved);

      typeAddress('Gran Rex');
      fireEvent.click(await screen.findByRole('option', { name: /Gran Rex/ }));

      await waitFor(() =>
        expect(screen.getByLabelText('Dirección')).toHaveValue(PLACE.address),
      );
      expect(fetchPlace).toHaveBeenCalledWith('lugar-1');
      expect(screen.queryByRole('option')).not.toBeInTheDocument();
      expect(screen.getByText(/Ciudad: Buenos Aires/)).toBeInTheDocument();
      expect(await submitted(onSubmit)).toMatchObject({
        venueName: 'Club Central',
        venueAddress: PLACE.address,
        venueCity: 'Buenos Aires',
        venuePlaceId: 'ChIJ-gran-rex',
        ...OBELISCO,
      });
    });

    it('con un lugar de Google el mapa queda fijo, para no perder el lugar por tocarlo sin querer', async () => {
      renderWith(LOCATED);

      expect(await mountedMap()).toMatchObject({
        center: OBELISCO,
        adjustable: false,
      });
      expect(
        screen.getByText(/Google Maps va a mostrar la ficha de este lugar/),
      ).toBeInTheDocument();
    });

    it('ajustar el punto a mano avisa que se verá por coordenadas, y al mover el mapa se guarda el punto sin el lugar', async () => {
      const onSubmit = renderWith(LOCATED);
      const { onMove } = await mountedMap();

      fireEvent.click(
        screen.getByRole('button', { name: 'Ajustar el punto a mano' }),
      );

      expect(mapControls.setAdjustable).toHaveBeenCalledWith(true);
      expect(screen.getByText(/por coordenadas/)).toBeInTheDocument();
      onMove({ latitude: -34.61, longitude: -58.39 });
      expect(await submitted(onSubmit)).toMatchObject({
        venuePlaceId: null,
        latitude: -34.61,
        longitude: -58.39,
        venueCity: 'Buenos Aires',
      });
    });

    it('si el nombre del lugar está vacío, lo completa con el del lugar elegido', async () => {
      renderWith({ ...saved, venueName: '' });

      typeAddress('Gran Rex');
      fireEvent.click(await screen.findByRole('option', { name: /Gran Rex/ }));

      await waitFor(() =>
        expect(screen.getByLabelText('Nombre del lugar')).toHaveValue(
          'Teatro Gran Rex',
        ),
      );
    });

    it('un punto marcado a mano se sigue ajustando moviendo el mapa', async () => {
      const onSubmit = renderWith(CUSTOM);
      const { center, adjustable, onMove } = await mountedMap();
      expect(center).toEqual(OBELISCO);
      expect(adjustable).toBe(true);
      expect(
        screen.queryByRole('button', { name: 'Ajustar el punto a mano' }),
      ).not.toBeInTheDocument();

      onMove({ latitude: -34.61, longitude: -58.39 });

      expect(await submitted(onSubmit)).toMatchObject({
        venueCity: 'Buenos Aires',
        latitude: -34.61,
        longitude: -58.39,
      });
    });

    it('quitar la ubicación deja solo la dirección escrita', async () => {
      const onSubmit = renderWith(LOCATED);

      fireEvent.click(
        screen.getByRole('button', { name: 'Quitar ubicación del mapa' }),
      );

      expect(await submitted(onSubmit)).toMatchObject({
        venueAddress: 'Av. Siempre Viva 742',
        venueCity: null,
        venuePlaceId: null,
        latitude: null,
        longitude: null,
      });
    });

    it('escribir la dirección a mano, sin elegir un lugar, guarda el evento sin ubicación', async () => {
      const onSubmit = renderWith(saved);

      typeAddress('Ruta 9 km 50, portón verde');
      await screen.findByRole('option', { name: /Gran Rex/ });

      expect(await submitted(onSubmit)).toMatchObject({
        venueAddress: 'Ruta 9 km 50, portón verde',
        venueCity: null,
        venuePlaceId: null,
        latitude: null,
        longitude: null,
      });
    });

    it('si Google no responde, la dirección se puede escribir igual', async () => {
      vi.mocked(searchPlaces).mockRejectedValue(new Error('sin conexión'));
      const onSubmit = renderWith(saved);

      typeAddress('Calle Falsa 123');
      await waitFor(() => expect(searchPlaces).toHaveBeenCalled());

      expect(screen.queryByRole('option')).not.toBeInTheDocument();
      expect(await submitted(onSubmit)).toMatchObject({
        venueAddress: 'Calle Falsa 123',
      });
    });

    it('sin la clave de Google la dirección es un campo de texto común', async () => {
      vi.mocked(isMapsEnabled).mockReturnValue(false);
      const onSubmit = renderWith(saved);

      typeAddress('Av. Corrientes 857');

      expect(await submitted(onSubmit)).toMatchObject({
        venueAddress: 'Av. Corrientes 857',
        latitude: null,
      });
      expect(searchPlaces).not.toHaveBeenCalled();
      expect(mountLocationMap).not.toHaveBeenCalled();
    });

    it('con el evento en curso la ubicación queda fija: no se busca, no se mueve ni se quita', () => {
      renderWith({ ...LOCATED, startDate: '2026-10-01T10:00' }, 'IN_PROGRESS');

      expect(screen.getByLabelText('Dirección')).toHaveAttribute('readonly');
      expect(
        screen.queryByRole('button', { name: 'Quitar ubicación del mapa' }),
      ).not.toBeInTheDocument();
      expect(mountLocationMap).not.toHaveBeenCalled();
    });
  });
});
