import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, mensajeDeError } from '../lib/api';
import { useHotel } from '../contexts/HotelContext';
import { useIsMobile } from '../hooks/useIsMobile';
import { buscarHuespedPorDni, buscarHuespedPorRuc, buscarHuespedesPorTexto, type Huesped } from '../lib/huespedes';
import { colorPorOrigen, labelPorOrigen } from '../lib/colorOrigen';

interface MovimientoCuenta {
  id: string;
  tipo: string;
  monto: number;
  metodo_pago: string | null;
  fecha: string;
  notas: string | null;
  personal: { nombre: string } | null;
}

interface HuespedInfo {
  nombres: string;
  apellidos: string;
  tipo_doc: string;
  nro_doc: string;
  telefono: string | null;
  correo: string | null;
  nacionalidad: string | null;
  origen: string | null;
  fecha_nacimiento: string | null;
  ruc: string | null;
  razon_social: string | null;
}

interface VehiculoInfo {
  id: string;
  marca: string | null;
  tipo: string | null;
  placa: string | null;
}

interface EstadiaDetalleData {
  id: string;
  estado_actual: string;
  saldo: number;
  checkin_real: string | null;
  checkout_real: string | null;
  facturable: boolean;
  movimientos: MovimientoCuenta[];
  reserva_habitacion: {
    tarifa_dia: number;
    dias: number;
    nro_personas: number;
    incluye_desayuno: boolean;
    cochera_id: string | null;
    observaciones: string | null;
    fecha_hora_checkout_prevista: string;
    habitaciones: { hab_numero: number; piso: number; tipo_id: string } | null;
    reservas: {
      huesped_id: string;
      origen: string;
      creado_por_agente: boolean;
      huespedes: HuespedInfo | null;
    } | null;
    vehiculos: VehiculoInfo | null;
  };
}

interface HabitacionDisponible {
  id: string;
  hab_numero: number;
  piso: number;
  estado: string;
  tipos_habitacion: { nombre: string; aforo_max: number } | null;
}

interface TipoHabitacionPrecios {
  id: string;
  precio_normal: number;
  precio_corporativo: number;
  precio_web: number;
  precio_por_hora: number | null;
  precio_costo: number;
}

type TipoCliente = 'normal' | 'corporativo' | 'web';

function precioSegunTipoCliente(precios: TipoHabitacionPrecios | null, tipoCliente: TipoCliente): number {
  if (!precios) return 0;
  if (tipoCliente === 'corporativo') return Number(precios.precio_corporativo);
  if (tipoCliente === 'web') return Number(precios.precio_web);
  return Number(precios.precio_normal);
}

interface Cochera {
  id: string;
  numero: string;
  tamano: string;
  tipo_vehiculo_permitido: string | null;
  estado: string;
  es_externa: boolean;
}

const TIPOS_MOVIMIENTO = ['pago', 'consumo_bazar', 'desayuno', 'cargo_mascota', 'ajuste', 'early', 'late', 'cochera', 'pax'];
const METODOS = ['efectivo', 'transferencia', 'yape', 'tarjeta'];
const ORIGENES = ['telefono', 'whatsapp', 'booking', 'airbnb', 'directo', 'walkin'];
const TIPOS_VEHICULO = [
  { value: 'auto', label: 'Auto' },
  { value: 'camioneta', label: 'Camioneta' },
  { value: 'moto', label: 'Moto' },
  { value: 'otro', label: 'Otro' },
];

const TIPO_LABEL: Record<string, string> = {
  alquiler: 'Alquiler',
  pago: 'Pago',
  consumo_bazar: 'Consumo de bazar',
  desayuno: 'Desayuno',
  cargo_mascota: 'Mascota',
  ajuste: 'Ajuste',
  early: 'Early (entrada temprana)',
  late: 'Late (salida tardía)',
  cochera: 'Cochera',
  pax: 'PAX (persona adicional)',
};

interface TipoDesayuno {
  id: string;
  nombre: string;
  precio: number;
  activo: boolean;
}

interface TipoCambioVigente {
  fecha: string;
  valor_compra: number;
  valor_venta: number;
}

interface ProductoBazar {
  id: string;
  nombre: string;
  precio: number;
  activo: boolean;
}

function ahoraLocal(): string {
  const d = new Date();
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

// ISO guardado en la base -> "YYYY-MM-DDTHH:mm" en hora local del
// navegador, el formato que espera un <input type="datetime-local">.
function aDatetimeLocal(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Días de CALENDARIO en Lima (fija UTC-5 todo el año), no horas exactas
// transcurridas desde el check-in -- mismo criterio que
// ReservasService.calcularDias() y EstadiasService.actualizar() en el
// backend: si se usaran horas exactas, una llegada temprana (que ya se
// cobra aparte como 'early') corría el punto de corte de cada "día" hacia
// una hora más temprana, y una salida a la hora estándar del hotel
// terminaba cayendo justo después de ese corte, sumando un día de más
// (caso real: check-in 07:07 a.m., salida 2 días después a las 12:00 p.m.
// -- daba 3 días, no 2). Con fechas de calendario, entrar cualquier hora
// del día X y salir cualquier hora del día X+2 son siempre 2 noches.
function calcularNochesDesdeCheckout(checkin: Date, checkout: Date): number {
  const OFFSET_LIMA_MS = 5 * 60 * 60 * 1000;
  const checkinLima = new Date(checkin.getTime() - OFFSET_LIMA_MS);
  const checkoutLima = new Date(checkout.getTime() - OFFSET_LIMA_MS);
  const checkinFecha = Date.UTC(checkinLima.getUTCFullYear(), checkinLima.getUTCMonth(), checkinLima.getUTCDate());
  const checkoutFecha = Date.UTC(checkoutLima.getUTCFullYear(), checkoutLima.getUTCMonth(), checkoutLima.getUTCDate());
  const noches = Math.round((checkoutFecha - checkinFecha) / (24 * 60 * 60 * 1000));
  return Math.max(1, noches);
}

export function EstadiaDetalle() {
  const { id } = useParams<{ id: string }>();
  const { hotelActual } = useHotel();
  const [estadia, setEstadia] = useState<EstadiaDetalleData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accionando, setAccionando] = useState(false);
  const [mostrarCheckout, setMostrarCheckout] = useState(false);
  const [checkoutReal, setCheckoutReal] = useState(ahoraLocal());
  const [tipoCambio, setTipoCambio] = useState<TipoCambioVigente | null>(null);
  const [cajaAbierta, setCajaAbierta] = useState(true);
  const [editandoMovimientoId, setEditandoMovimientoId] = useState<string | null>(null);
  const [montoEdicion, setMontoEdicion] = useState('');
  const [metodoEdicion, setMetodoEdicion] = useState('efectivo');
  const [notasEdicion, setNotasEdicion] = useState('');
  const [mostrarEditar, setMostrarEditar] = useState(false);
  const [mostrarTraslado, setMostrarTraslado] = useState(false);
  const [tiposHabitacion, setTiposHabitacion] = useState<TipoHabitacionPrecios[]>([]);
  const esAdmin = hotelActual?.rol === 'admin';

  useEffect(() => {
    if (!hotelActual) return;
    api
      .get<TipoCambioVigente | null>(`/hoteles/${hotelActual.hotelId}/tipo-cambio/vigente`)
      .then(setTipoCambio)
      .catch(() => {});
  }, [hotelActual]);

  useEffect(() => {
    if (!hotelActual) return;
    api
      .get<TipoHabitacionPrecios[]>(`/hoteles/${hotelActual.hotelId}/tipos-habitacion`)
      .then(setTiposHabitacion)
      .catch(() => {});
  }, [hotelActual]);

  useEffect(() => {
    if (!hotelActual) return;
    // Se asume caja abierta mientras no se sepa lo contrario, para no
    // bloquear el formulario de golpe si esta consulta tarda o falla; el
    // backend igual rechaza el pago si de verdad no hay sesión abierta.
    api
      .get(`/hoteles/${hotelActual.hotelId}/caja/actual`)
      .then(() => setCajaAbierta(true))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 404) setCajaAbierta(false);
      });
  }, [hotelActual]);

  function cargar() {
    if (!hotelActual || !id) return;
    api
      .get<EstadiaDetalleData>(`/hoteles/${hotelActual.hotelId}/estadias/${id}`)
      .then(setEstadia)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Error al cargar'));
  }

  useEffect(cargar, [hotelActual, id]);

  async function confirmarCheckout() {
    if (!hotelActual || !id) return;
    setAccionando(true);
    setError(null);
    try {
      // El POST ya responde con la estadía actualizada (misma forma que
      // cargar()) -- usarla directo ahorra un viaje de red completo que
      // antes se pedía de nuevo sin necesidad, justo después de guardar.
      const actualizada = await api.post<EstadiaDetalleData>(`/hoteles/${hotelActual.hotelId}/estadias/${id}/checkout`, {
        checkoutReal: new Date(checkoutReal).toISOString(),
      });
      setMostrarCheckout(false);
      setEstadia(actualizada);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo hacer el checkout');
    } finally {
      setAccionando(false);
    }
  }

  // Revierte un checkout hecho por error -- solo tiene sentido pedirlo muy
  // poco después (ver EstadiasService.deshacerCheckout(): el backend lo
  // rechaza si la habitación ya no sigue exactamente en "Limpieza" o si HK
  // ya inició la tarea de limpieza que generó).
  async function deshacerCheckout() {
    if (!hotelActual || !id) return;
    if (!confirm('¿Deshacer este checkout? La habitación vuelve a quedar "Ocupada" con este huésped.')) return;
    setAccionando(true);
    setError(null);
    try {
      const actualizada = await api.post<EstadiaDetalleData>(
        `/hoteles/${hotelActual.hotelId}/estadias/${id}/deshacer-checkout`,
      );
      setEstadia(actualizada);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo deshacer el checkout');
    } finally {
      setAccionando(false);
    }
  }

  async function anularMovimiento(movimientoId: string) {
    if (!hotelActual || !id) return;
    if (!confirm('¿Anular este cargo? El importe pasará a S/. 0 y no se puede deshacer.')) return;
    setAccionando(true);
    setError(null);
    try {
      const actualizada = await api.post<EstadiaDetalleData>(
        `/hoteles/${hotelActual.hotelId}/estadias/${id}/movimientos/${movimientoId}/anular`,
      );
      setEstadia(actualizada);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo anular el cargo');
    } finally {
      setAccionando(false);
    }
  }

  function iniciarEdicionMonto(movimientoId: string, montoActual: number, metodoActual: string | null, notasActuales: string | null) {
    setEditandoMovimientoId(movimientoId);
    setMontoEdicion(String(montoActual));
    setMetodoEdicion(metodoActual ?? 'efectivo');
    setNotasEdicion(notasActuales ?? '');
    setError(null);
  }

  async function guardarEdicionMonto(movimientoId: string, teniaMetodo: boolean) {
    if (!hotelActual || !id || montoEdicion === '') return;
    setAccionando(true);
    setError(null);
    try {
      const actualizada = await api.patch<EstadiaDetalleData>(
        `/hoteles/${hotelActual.hotelId}/estadias/${id}/movimientos/${movimientoId}`,
        {
          monto: Number(montoEdicion),
          metodoPago: teniaMetodo ? metodoEdicion : undefined,
          notas: notasEdicion,
        },
      );
      setEditandoMovimientoId(null);
      setEstadia(actualizada);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo editar el movimiento');
    } finally {
      setAccionando(false);
    }
  }

  if (!hotelActual) return null;
  if (error && !estadia) return <p style={{ color: 'var(--danger)' }}>{error}</p>;
  if (!estadia) return <p style={{ color: 'var(--text-muted)' }}>Cargando...</p>;

  // Neto de todo lo que NO es 'pago' (alquiler, early, late, cochera,
  // consumo_bazar, desayuno, mascota, cargo_mascota y también 'ajuste' --
  // un ajuste negativo, como una corrección de días cobrados de más, debe
  // RESTAR acá, no quedar afuera). Si solo se sumaran los montos
  // positivos (como antes), un ajuste negativo seguía contando como
  // "cargado" el monto original sin corregir, y "Total cargado - Total
  // pagado" dejaba de coincidir con el Adeudado real (que sí usa
  // estadia.saldo, la suma de TODOS los movimientos -- ver
  // EstadiasService.recalcularSaldo()).
  const totalCargos = estadia.movimientos
    .filter((m) => m.tipo !== 'pago')
    .reduce((acc, m) => acc + Number(m.monto), 0);
  const totalPagado = Math.abs(
    estadia.movimientos.filter((m) => m.tipo === 'pago').reduce((acc, m) => acc + Number(m.monto), 0),
  );

  return (
    <div>
      <Link to="/estadias" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
        ← Volver a estadías
      </Link>

      <div style={{ margin: '12px 0 20px' }}>
        <h1 style={{ fontSize: 20 }}>
          Habitación {estadia.reserva_habitacion.habitaciones?.hab_numero} ·{' '}
          {estadia.reserva_habitacion.reservas?.huespedes
            ? `${estadia.reserva_habitacion.reservas.huespedes.nombres} ${estadia.reserva_habitacion.reservas.huespedes.apellidos}`
            : '—'}
        </h1>
        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '4px 0 0', display: 'flex', alignItems: 'center', gap: 8 }}>
          Estado: {estadia.estado_actual}
          {estadia.reserva_habitacion.reservas && (
            <span
              style={{
                background: colorPorOrigen({
                  creadoPorAgente: estadia.reserva_habitacion.reservas.creado_por_agente,
                  origen: estadia.reserva_habitacion.reservas.origen,
                }),
                color: '#fff',
                borderRadius: 999,
                padding: '2px 8px',
                fontSize: 11,
                fontWeight: 600,
              }}
            >
              {labelPorOrigen({
                creadoPorAgente: estadia.reserva_habitacion.reservas.creado_por_agente,
                origen: estadia.reserva_habitacion.reservas.origen,
              })}
            </span>
          )}
        </p>
        {estadia.reserva_habitacion.observaciones && (
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '4px 0 0' }}>
            Observaciones: {estadia.reserva_habitacion.observaciones}
          </p>
        )}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 24, marginBottom: 20 }}>
        <div>
          <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 2px' }}>Tarifa</p>
          <p style={{ fontSize: 18, fontWeight: 600, margin: 0 }}>
            PEN {Number(estadia.reserva_habitacion.tarifa_dia).toFixed(2)}
            <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>
              {' '}/día × {estadia.reserva_habitacion.dias}
            </span>
          </p>
        </div>
        <div>
          <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 2px' }}>Total cargado</p>
          <p style={{ fontSize: 18, fontWeight: 600, margin: 0 }}>PEN {totalCargos.toFixed(2)}</p>
        </div>
        <div>
          <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 2px' }}>Pagado</p>
          <p style={{ fontSize: 18, fontWeight: 600, margin: 0, color: 'var(--disponible)' }}>
            PEN {totalPagado.toFixed(2)}
          </p>
        </div>
        <div>
          <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 2px' }}>Adeudado</p>
          <p
            style={{
              fontSize: 18,
              fontWeight: 600,
              margin: 0,
              color: estadia.saldo > 0 ? 'var(--ocupada)' : 'var(--text-primary)',
            }}
          >
            PEN {Number(estadia.saldo).toFixed(2)}
          </p>
        </div>
      </div>

      {error && <p style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 12 }}>{error}</p>}

      {estadia.estado_actual === 'en_curso' && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 20 }}>
          <button onClick={() => setMostrarEditar(true)} style={btnSecondary}>
            Editar estadía
          </button>
          <button onClick={() => setMostrarTraslado(true)} style={btnSecondary}>
            Traslado de habitación
          </button>
        </div>
      )}

      {mostrarTraslado && (
        <TrasladoHabitacionModal
          hotelId={hotelActual.hotelId}
          estadiaId={estadia.id}
          habitacionActualNumero={estadia.reserva_habitacion.habitaciones?.hab_numero ?? 0}
          nroPersonas={estadia.reserva_habitacion.nro_personas}
          onClose={() => setMostrarTraslado(false)}
          onTrasladado={() => {
            setMostrarTraslado(false);
            cargar();
          }}
        />
      )}

      {mostrarEditar && (
        <EditarEstadiaModal
          hotelId={hotelActual.hotelId}
          estadiaId={estadia.id}
          checkinReal={estadia.checkin_real}
          tarifaActual={estadia.reserva_habitacion.tarifa_dia}
          diasActuales={estadia.reserva_habitacion.dias}
          checkoutActual={estadia.reserva_habitacion.fecha_hora_checkout_prevista}
          nroPersonasActual={estadia.reserva_habitacion.nro_personas}
          incluyeDesayunoActual={estadia.reserva_habitacion.incluye_desayuno}
          facturableActual={estadia.facturable}
          tipoHabitacionId={estadia.reserva_habitacion.habitaciones?.tipo_id}
          precios={tiposHabitacion.find((t) => t.id === estadia.reserva_habitacion.habitaciones?.tipo_id) ?? null}
          huespedId={estadia.reserva_habitacion.reservas?.huesped_id ?? ''}
          huesped={estadia.reserva_habitacion.reservas?.huespedes ?? null}
          cocheraActualId={estadia.reserva_habitacion.cochera_id}
          vehiculoActual={estadia.reserva_habitacion.vehiculos}
          origenActual={estadia.reserva_habitacion.reservas?.origen ?? 'walkin'}
          observacionesActual={estadia.reserva_habitacion.observaciones}
          onClose={() => setMostrarEditar(false)}
          onGuardado={(actualizada) => {
            setMostrarEditar(false);
            if (actualizada) setEstadia(actualizada);
            else cargar();
          }}
        />
      )}

      {estadia.estado_actual === 'en_curso' && !mostrarCheckout && (
        <button
          onClick={() => {
            setCheckoutReal(ahoraLocal());
            setMostrarCheckout(true);
          }}
          style={{ ...btnPrimary, marginBottom: 20 }}
        >
          Hacer checkout
        </button>
      )}

      {estadia.estado_actual === 'en_curso' && mostrarCheckout && (
        <div
          style={{
            background: 'var(--surface-1)',
            border: '1px solid var(--border)',
            borderRadius: 12,
            padding: 16,
            marginBottom: 20,
            display: 'flex',
            gap: 8,
            alignItems: 'flex-end',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ width: 220 }}>
            <label style={labelStyle}>Fecha y hora de salida</label>
            <input
              type="datetime-local"
              value={checkoutReal}
              onChange={(e) => setCheckoutReal(e.target.value)}
              style={inputStyle}
              required
            />
            <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>
              El checkout ya no cobra late solo. Si corresponde, regístralo primero abajo en "Registrar
              movimiento" (Tipo: Late) antes de confirmar el checkout.
            </p>
          </div>
          <button onClick={confirmarCheckout} disabled={accionando} style={btnPrimary}>
            Confirmar checkout
          </button>
          <button onClick={() => setMostrarCheckout(false)} style={btnSecondary}>
            Cancelar
          </button>
        </div>
      )}

      {estadia.estado_actual === 'finalizada' && (
        <button
          onClick={deshacerCheckout}
          disabled={accionando}
          style={{ ...btnSecondary, marginBottom: 20 }}
          title='Solo funciona si nada más pasó desde el checkout: la habitación debe seguir en "Limpieza" y HK no debe haber iniciado la tarea de limpieza.'
        >
          Deshacer checkout
        </button>
      )}

      {(estadia.estado_actual !== 'finalizada' || Number(estadia.saldo) > 0) && (
        <RegistrarMovimientoForm
          hotelId={hotelActual.hotelId}
          estadiaId={estadia.id}
          saldoActual={Number(estadia.saldo)}
          tipoCambio={tipoCambio}
          cajaAbierta={cajaAbierta}
          soloPagoAjuste={estadia.estado_actual === 'finalizada'}
          onRegistrado={setEstadia}
        />
      )}

      <div style={{ overflowX: 'auto', border: '2px solid var(--table-header-border)', borderRadius: 'var(--radius)', marginTop: 16 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 640 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--text-secondary)', fontSize: 11 }}>
              <th style={thStyle}>Fecha</th>
              <th style={thStyle}>Tipo</th>
              <th style={thStyle}>Monto</th>
              <th style={thStyle}>Método</th>
              <th style={thStyle}>Personal</th>
              <th style={thStyle}>Notas</th>
              <th style={{ ...thStyle, borderRight: 'none' }}></th>
            </tr>
          </thead>
          <tbody>
            {estadia.movimientos.map((m) => {
              // Un monto negativo es un pago/abono del huésped (reduce la
              // deuda); positivo es un cargo -- lo que se le está cobrando
              // (cuenta por cobrar). Se distinguen por color para que se
              // note de un vistazo cuál es cuál en un libro que mezcla los
              // dos tipos de movimiento.
              const esPago = Number(m.monto) < 0;
              const esCargoAnulable = Number(m.monto) > 0 && estadia.estado_actual !== 'finalizada';
              const color = esPago ? 'var(--ingreso)' : 'var(--disponible)';
              const bg = esPago ? 'var(--ingreso-bg)' : 'var(--disponible-bg)';
              return (
                <tr key={m.id} style={{ background: bg }}>
                  <td style={{ ...tdStyle, color }}>{new Date(m.fecha).toLocaleString()}</td>
                  <td style={{ ...tdStyle, color, fontWeight: 500 }}>{TIPO_LABEL[m.tipo] ?? m.tipo}</td>
                  <td style={{ ...tdStyle, color, fontWeight: 600 }}>
                    {editandoMovimientoId === m.id ? (
                      <input
                        type="number"
                        step={0.01}
                        value={montoEdicion}
                        onChange={(e) => setMontoEdicion(e.target.value)}
                        style={{ width: 90, padding: '2px 4px', fontSize: 12 }}
                        autoFocus
                      />
                    ) : (
                      m.monto
                    )}
                  </td>
                  <td style={{ ...tdStyle, color }}>
                    {editandoMovimientoId === m.id && m.metodo_pago !== null ? (
                      <select
                        value={metodoEdicion}
                        onChange={(e) => setMetodoEdicion(e.target.value)}
                        style={{ fontSize: 12, padding: '2px 4px' }}
                      >
                        {METODOS.map((met) => (
                          <option key={met} value={met}>
                            {met}
                          </option>
                        ))}
                      </select>
                    ) : (
                      m.metodo_pago ?? '—'
                    )}
                  </td>
                  <td style={{ ...tdStyle, color }}>{m.personal?.nombre ?? '—'}</td>
                  <td style={{ ...tdStyle, color }}>
                    {editandoMovimientoId === m.id ? (
                      <input
                        value={notasEdicion}
                        onChange={(e) => setNotasEdicion(e.target.value)}
                        style={{ width: 160, padding: '2px 4px', fontSize: 12 }}
                      />
                    ) : (
                      m.notas ?? ''
                    )}
                  </td>
                  <td style={{ ...tdStyle, borderRight: 'none' }}>
                    {editandoMovimientoId === m.id ? (
                      <span style={{ display: 'flex', gap: 8 }}>
                        <button
                          onClick={() => guardarEdicionMonto(m.id, m.metodo_pago !== null)}
                          disabled={accionando}
                          style={{ border: 'none', background: 'transparent', color: 'var(--brand)', fontSize: 12, textDecoration: 'underline', cursor: 'pointer', padding: 0 }}
                        >
                          Guardar
                        </button>
                        <button
                          onClick={() => setEditandoMovimientoId(null)}
                          disabled={accionando}
                          style={{ border: 'none', background: 'transparent', color: 'var(--text-secondary)', fontSize: 12, textDecoration: 'underline', cursor: 'pointer', padding: 0 }}
                        >
                          Cancelar
                        </button>
                      </span>
                    ) : (
                      <span style={{ display: 'flex', gap: 8 }}>
                        {esCargoAnulable && (
                          <button
                            onClick={() => anularMovimiento(m.id)}
                            disabled={accionando}
                            style={{
                              border: 'none',
                              background: 'transparent',
                              color: 'var(--danger)',
                              fontSize: 12,
                              textDecoration: 'underline',
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            Anular
                          </button>
                        )}
                        {esAdmin && (
                          <button
                            onClick={() => iniciarEdicionMonto(m.id, Number(m.monto), m.metodo_pago, m.notas)}
                            disabled={accionando}
                            style={{ border: 'none', background: 'transparent', color: 'var(--text-secondary)', fontSize: 12, textDecoration: 'underline', cursor: 'pointer', padding: 0 }}
                          >
                            Editar
                          </button>
                        )}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function EditarEstadiaModal({
  hotelId,
  estadiaId,
  checkinReal,
  tarifaActual,
  diasActuales,
  checkoutActual,
  nroPersonasActual,
  incluyeDesayunoActual,
  facturableActual,
  precios,
  huespedId,
  huesped,
  cocheraActualId,
  vehiculoActual,
  origenActual,
  observacionesActual,
  onClose,
  onGuardado,
}: {
  hotelId: string;
  estadiaId: string;
  checkinReal: string | null;
  tarifaActual: number;
  diasActuales: number;
  checkoutActual: string;
  nroPersonasActual: number;
  incluyeDesayunoActual: boolean;
  facturableActual: boolean;
  tipoHabitacionId?: string;
  precios: TipoHabitacionPrecios | null;
  huespedId: string;
  huesped: HuespedInfo | null;
  cocheraActualId: string | null;
  vehiculoActual: VehiculoInfo | null;
  origenActual: string;
  observacionesActual: string | null;
  onClose: () => void;
  onGuardado: (estadia?: EstadiaDetalleData) => void;
}) {
  const isMobile = useIsMobile();

  const [huespedIdActivo, setHuespedIdActivo] = useState(huespedId);
  const [busqueda, setBusqueda] = useState('');
  const [buscando, setBuscando] = useState(false);
  const [mensajeBusqueda, setMensajeBusqueda] = useState<string | null>(null);
  const [resultados, setResultados] = useState<Huesped[]>([]);
  const reasignando = huespedIdActivo !== huespedId;

  const [nombres, setNombres] = useState(huesped?.nombres ?? '');
  const [apellidos, setApellidos] = useState(huesped?.apellidos ?? '');
  const [tipoDoc, setTipoDoc] = useState(huesped?.tipo_doc ?? 'dni');
  const [nroDoc, setNroDoc] = useState(huesped?.nro_doc ?? '');
  const [telefono, setTelefono] = useState(huesped?.telefono ?? '');
  const [correo, setCorreo] = useState(huesped?.correo ?? '');
  const [nacionalidad, setNacionalidad] = useState(huesped?.nacionalidad ?? '');
  const [origen, setOrigen] = useState(huesped?.origen ?? '');
  const [fechaNacimiento, setFechaNacimiento] = useState(huesped?.fecha_nacimiento ?? '');
  const [ruc, setRuc] = useState(huesped?.ruc ?? '');
  const [razonSocial, setRazonSocial] = useState(huesped?.razon_social ?? '');

  const [nroPersonas, setNroPersonas] = useState(nroPersonasActual);
  const [tipoCliente, setTipoCliente] = useState<TipoCliente>('normal');
  const [tarifaDiaNueva, setTarifaDiaNueva] = useState(String(tarifaActual));
  const [nochesTotal, setNochesTotal] = useState(diasActuales);
  const [checkoutPrevisto, setCheckoutPrevisto] = useState(aDatetimeLocal(checkoutActual));
  // true apenas se edita la salida programada directamente en vez de la
  // cantidad de noches -- a partir de ahí se manda la fecha/hora elegida
  // tal cual (EstadiasService.actualizar() deriva las noches solo, mismo
  // criterio de "mismo día = 1 noche"); si no, se manda un delta relativo
  // de noches que preserva la hora de salida que ya tenía (mismo mecanismo
  // que ya existía).
  const [checkoutEditadoManual, setCheckoutEditadoManual] = useState(false);
  const [incluyeDesayuno, setIncluyeDesayuno] = useState(incluyeDesayunoActual);
  const [facturable, setFacturable] = useState(facturableActual);
  const [origenReserva, setOrigenReserva] = useState(origenActual);
  const [observaciones, setObservaciones] = useState(observacionesActual ?? '');

  const [tieneVehiculo, setTieneVehiculo] = useState(!!vehiculoActual);
  const [vehiculoMarca, setVehiculoMarca] = useState(vehiculoActual?.marca ?? '');
  const [vehiculoTipo, setVehiculoTipo] = useState(vehiculoActual?.tipo ?? '');
  const [vehiculoPlaca, setVehiculoPlaca] = useState(vehiculoActual?.placa ?? '');
  const [cocheras, setCocheras] = useState<Cochera[]>([]);
  const [cocheraId, setCocheraId] = useState(cocheraActualId ?? '');

  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<Cochera[]>(`/hoteles/${hotelId}/cocheras`).then(setCocheras).catch(() => {});
  }, [hotelId]);

  const cocherasSeleccionables = cocheras.filter((c) => c.estado === 'disponible' || c.id === cocheraActualId);
  const precioCosto = precios ? Number(precios.precio_costo) : 0;
  const tarifaBajoCosto = precioCosto > 0 && Number(tarifaDiaNueva) < precioCosto;

  function cambiarTipoCliente(valor: TipoCliente) {
    setTipoCliente(valor);
    setTarifaDiaNueva(String(precioSegunTipoCliente(precios, valor)));
  }

  // "Cantidad de noches" y "Fecha y hora de salida programada" están
  // sincronizados en ambos sentidos. Editar noches desplaza el checkout
  // ACTUAL (checkoutActual) esa cantidad de días de diferencia respecto a
  // diasActuales -- preserva la hora de salida que ya tenía, igual que el
  // delta relativo de antes. Editar el checkout directamente recalcula las
  // noches desde el check-in real, y esa elección manual queda fija.
  function cambiarNoches(valorTexto: string) {
    const valor = valorTexto === '' ? 0 : Math.max(1, Number(valorTexto));
    setNochesTotal(valor);
    setCheckoutEditadoManual(false);
    if (valor > 0) {
      const nuevoCheckout = new Date(
        new Date(checkoutActual).getTime() + (valor - diasActuales) * 24 * 60 * 60 * 1000,
      );
      setCheckoutPrevisto(aDatetimeLocal(nuevoCheckout.toISOString()));
    }
  }

  function cambiarCheckoutPrevisto(valor: string) {
    setCheckoutPrevisto(valor);
    setCheckoutEditadoManual(true);
    if (valor && checkinReal) {
      setNochesTotal(calcularNochesDesdeCheckout(new Date(checkinReal), new Date(valor)));
    }
  }

  function seleccionarHuesped(h: Huesped) {
    setHuespedIdActivo(h.id);
    setNombres(h.nombres);
    setApellidos(h.apellidos);
    setTipoDoc(h.tipo_doc);
    setNroDoc(h.nro_doc);
    setTelefono(h.telefono ?? '');
    setCorreo(h.correo ?? '');
    setNacionalidad(h.nacionalidad ?? '');
    setOrigen(h.origen ?? '');
    setFechaNacimiento(h.fecha_nacimiento ?? '');
    setRuc(h.ruc ?? '');
    setRazonSocial(h.razon_social ?? '');
    setResultados([]);
    setMensajeBusqueda('Huésped encontrado — se reasignará esta habitación a esta persona al guardar.');
  }

  function cancelarReasignacion() {
    setHuespedIdActivo(huespedId);
    setNombres(huesped?.nombres ?? '');
    setApellidos(huesped?.apellidos ?? '');
    setTipoDoc(huesped?.tipo_doc ?? 'dni');
    setNroDoc(huesped?.nro_doc ?? '');
    setTelefono(huesped?.telefono ?? '');
    setCorreo(huesped?.correo ?? '');
    setNacionalidad(huesped?.nacionalidad ?? '');
    setOrigen(huesped?.origen ?? '');
    setFechaNacimiento(huesped?.fecha_nacimiento ?? '');
    setRuc(huesped?.ruc ?? '');
    setRazonSocial(huesped?.razon_social ?? '');
    setBusqueda('');
    setMensajeBusqueda(null);
    setResultados([]);
  }

  async function buscar() {
    const q = busqueda.trim();
    if (!q) return;
    setBuscando(true);
    setError(null);
    setResultados([]);
    setMensajeBusqueda(null);
    try {
      if (/^\d{11}$/.test(q)) {
        const porRuc = await buscarHuespedPorRuc(hotelId, q);
        if (porRuc) {
          seleccionarHuesped(porRuc);
          return;
        }
      }
      const porDoc = await buscarHuespedPorDni(hotelId, q);
      if (porDoc) {
        seleccionarHuesped(porDoc);
        return;
      }
      const varios = await buscarHuespedesPorTexto(hotelId, q);
      if (varios.length === 1) {
        seleccionarHuesped(varios[0]);
      } else if (varios.length > 1) {
        setResultados(varios);
      } else {
        setMensajeBusqueda('No se encontró ningún huésped con ese dato.');
      }
    } catch (err) {
      setError(mensajeDeError(err, 'No se pudo buscar el huésped'));
    } finally {
      setBuscando(false);
    }
  }

  async function guardar(e: FormEvent) {
    e.preventDefault();
    setEnviando(true);
    setError(null);
    try {
      const cambiosEstadia: Record<string, string | number | boolean> = {};
      const tarifaNum = Number(tarifaDiaNueva);
      if (tarifaNum !== tarifaActual) cambiosEstadia.tarifaDiaNueva = tarifaNum;
      // Siempre se manda la fecha/hora de salida absoluta (checkoutPrevistoNuevo)
      // en vez del delta relativo (diasAdicionales) -- este último tiene un
      // tope de -90 en el backend pensado para quien llama a la API
      // directamente sin ver un preview antes de guardar (ver
      // actualizar-estadia.dto.ts). Acá, cambiar "Noches" ya recalculó
      // checkoutPrevisto más arriba (cambiarNoches()) preservando la hora que
      // tenía, así que da exactamente el mismo resultado que editar la fecha
      // a mano, pero sin ese tope -- antes, corregir un error de digitación
      // grande (ej. 270 noches por error en vez de 1) quedaba bloqueado acá
      // mismo y solo se podía arreglar por SQL directo en la base de datos.
      if (checkoutEditadoManual || nochesTotal !== diasActuales) {
        cambiosEstadia.checkoutPrevistoNuevo = new Date(checkoutPrevisto).toISOString();
      }
      if (nroPersonas !== nroPersonasActual) cambiosEstadia.nroPersonas = nroPersonas;
      if (incluyeDesayuno !== incluyeDesayunoActual) cambiosEstadia.incluyeDesayuno = incluyeDesayuno;
      if (facturable !== facturableActual) cambiosEstadia.facturable = facturable;
      if (origenReserva !== origenActual) cambiosEstadia.origen = origenReserva;
      if (observaciones !== (observacionesActual ?? '')) cambiosEstadia.observaciones = observaciones;
      if (tieneVehiculo) {
        if (vehiculoMarca !== (vehiculoActual?.marca ?? '')) cambiosEstadia.vehiculoMarca = vehiculoMarca;
        if (vehiculoTipo !== (vehiculoActual?.tipo ?? '')) cambiosEstadia.vehiculoTipo = vehiculoTipo;
        if (vehiculoPlaca !== (vehiculoActual?.placa ?? '')) cambiosEstadia.vehiculoPlaca = vehiculoPlaca;
        if (cocheraId && cocheraId !== cocheraActualId) cambiosEstadia.cocheraId = cocheraId;
      } else if (vehiculoActual) {
        // Se desmarcó "tiene vehículo" habiendo un vehículo cargado: limpia
        // sus datos y libera la cochera si tenía una asignada. Los 3 campos
        // del vehículo se mandan siempre (aunque ya estuvieran vacíos) para
        // que quede un cambio real que guardar -- si no, al desmarcar un
        // vehículo sin cochera ni datos cargados no había ningún campo que
        // difiriera y el formulario quedaba trabado en "No hay cambios para
        // guardar".
        cambiosEstadia.vehiculoMarca = '';
        cambiosEstadia.vehiculoTipo = '';
        cambiosEstadia.vehiculoPlaca = '';
        if (cocheraActualId) cambiosEstadia.quitarCochera = true;
      }
      if (reasignando) cambiosEstadia.nuevoHuespedId = huespedIdActivo;

      // Reasignar a un huésped ya existente NUNCA edita sus datos en el
      // mismo paso: ese registro puede estar compartido por otras
      // habitaciones (ej. el contacto de un grupo), así que tocar sus
      // campos aquí corrompería esas otras reservas también. Editar datos
      // en línea solo aplica cuando se sigue apuntando al huésped original.
      //
      // nombres/apellidos NUNCA se mandan desde acá, ni siquiera sin
      // reasignar: son identidad de un registro compartido por todas las
      // estadías/reservas de esa persona, y este modal siempre trabaja
      // sobre un huésped ya existente (no hay alta de huésped nuevo aquí).
      // Los inputs quedan deshabilitados -- si el nombre está mal escrito
      // se corrige en Huéspedes; si es otra persona, se usa "Buscar".
      const cambiosHuesped: Record<string, string> = {};
      if (!reasignando) {
        if (tipoDoc !== huesped?.tipo_doc) cambiosHuesped.tipoDoc = tipoDoc;
        if (nroDoc !== huesped?.nro_doc) cambiosHuesped.nroDoc = nroDoc;
        if (telefono !== (huesped?.telefono ?? '')) cambiosHuesped.telefono = telefono;
        if (correo !== (huesped?.correo ?? '')) cambiosHuesped.correo = correo;
        if (nacionalidad !== (huesped?.nacionalidad ?? '')) cambiosHuesped.nacionalidad = nacionalidad;
        if (nacionalidad === 'extranjero' && origen !== (huesped?.origen ?? '')) cambiosHuesped.origen = origen;
        if (fechaNacimiento !== (huesped?.fecha_nacimiento ?? '')) cambiosHuesped.fechaNacimiento = fechaNacimiento;
        if (ruc !== (huesped?.ruc ?? '')) cambiosHuesped.ruc = ruc;
        if (razonSocial !== (huesped?.razon_social ?? '')) cambiosHuesped.razonSocial = razonSocial;
      }

      if (Object.keys(cambiosHuesped).length === 0 && Object.keys(cambiosEstadia).length === 0) {
        setError('No hay cambios para guardar');
        setEnviando(false);
        return;
      }

      if (Object.keys(cambiosHuesped).length > 0) {
        await api.patch(`/hoteles/${hotelId}/huespedes/${huespedId}`, cambiosHuesped);
      }
      // Si también se tocó la estadía, ese PATCH ya responde con la
      // estadía completa y recién recargada (incluye el cambio de huésped
      // de arriba, porque se vuelve a consultar todo junto) -- se la pasa
      // al padre para que la use directo en vez de pedirla de nuevo. Solo
      // si lo único que cambió fue el huésped (sin tocar la estadía) no hay
      // ninguna respuesta así disponible, y el padre tiene que recargar.
      let actualizada: EstadiaDetalleData | undefined;
      if (Object.keys(cambiosEstadia).length > 0) {
        actualizada = await api.patch<EstadiaDetalleData>(`/hoteles/${hotelId}/estadias/${estadiaId}`, cambiosEstadia);
      }
      onGuardado(actualizada);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setError(
          `${err.message} — si es una persona distinta, usa "Buscar huésped" arriba para reasignar la habitación en vez de editar estos datos.`,
        );
      } else {
        setError(err instanceof ApiError ? err.message : 'No se pudo guardar');
      }
    } finally {
      setEnviando(false);
    }
  }

  const gridRowStyle: CSSProperties = {
    display: 'grid',
    gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr',
    gap: 16,
  };

  return (
    <div style={overlayStyle}>
      <div style={{ ...modalStyle, maxWidth: isMobile ? 560 : 960 }}>
        <h2 style={{ fontSize: 17, marginBottom: 16 }}>Editar estadía</h2>
        {error && <p style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 12 }}>{error}</p>}

        <form onSubmit={guardar} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* ---------- Buscar/reasignar huésped ---------- */}
          <div style={cardStyle}>
            <p style={cardTitleStyle}>Buscar huésped</p>
            <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 8px' }}>
              Usa esto solo si la habitación quedó asignada al huésped equivocado (ej. se registró bajo el
              contacto de un grupo) y quieres reasignarla a otra persona que ya existe en el sistema. Para
              corregir un dato del huésped actual (typo en el nombre, teléfono, etc.), edítalo directamente
              abajo sin buscar.
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <input
                value={busqueda}
                onChange={(e) => {
                  setBusqueda(e.target.value);
                  setMensajeBusqueda(null);
                  setResultados([]);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    buscar();
                  }
                }}
                placeholder="DNI, nombre, apellido, RUC o razón social"
                style={{ ...inputStyle, flex: 1, minWidth: 220 }}
              />
              <button type="button" onClick={buscar} disabled={buscando} style={btnSecondary}>
                {buscando ? 'Buscando...' : 'Buscar'}
              </button>
              {reasignando && (
                <button type="button" onClick={cancelarReasignacion} style={btnSecondary}>
                  Cancelar reasignación
                </button>
              )}
            </div>
            {mensajeBusqueda && (
              <p
                style={{
                  fontSize: 11,
                  color: reasignando ? 'var(--disponible)' : 'var(--text-muted)',
                  margin: '6px 0 0',
                }}
              >
                {mensajeBusqueda}
              </p>
            )}
            {resultados.length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <p style={{ fontSize: 11, color: 'var(--text-secondary)', margin: 0 }}>
                  Se encontró más de un huésped, elige uno:
                </p>
                {resultados.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => seleccionarHuesped(h)}
                    style={{ ...btnSecondary, textAlign: 'left' }}
                  >
                    {h.apellidos}, {h.nombres} — {h.tipo_doc.toUpperCase()} {h.nro_doc}
                    {h.razon_social ? ` — ${h.razon_social}` : ''}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* ---------- Datos personales + Nacionalidad/facturación ---------- */}
          <div style={gridRowStyle}>
            <div style={cardStyle}>
              <p style={cardTitleStyle}>Datos personales</p>
              {reasignando && (
                <p style={{ fontSize: 11, color: 'var(--disponible)', margin: '0 0 8px' }}>
                  Mostrando los datos del huésped que se va a asignar a esta habitación (de solo lectura).
                </p>
              )}
              {!reasignando && (
                <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                  Nombres y apellidos pertenecen a la ficha del huésped y no se editan desde aquí. Si están mal
                  escritos, corrígelos en Huéspedes. Si esta habitación es de una persona distinta, usa "Buscar"
                  arriba para reasignarla — nunca escribas el nombre nuevo encima.
                </p>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                <div style={{ width: 150 }}>
                  <label style={labelStyle}>Tipo de documento</label>
                  <select value={tipoDoc} onChange={(e) => setTipoDoc(e.target.value)} style={inputStyle} disabled={reasignando}>
                    <option value="dni">DNI</option>
                    <option value="pasaporte">Pasaporte</option>
                    <option value="carnet_extranjeria">Carnet de extranjería</option>
                    <option value="cedula">Cédula</option>
                    <option value="otro">Otro</option>
                  </select>
                </div>
                <div style={{ flex: 1, minWidth: 140 }}>
                  <label style={labelStyle}>Número de documento</label>
                  <input value={nroDoc} onChange={(e) => setNroDoc(e.target.value)} style={inputStyle} required disabled={reasignando} />
                </div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                <div style={{ flex: 1, minWidth: 140 }}>
                  <label style={labelStyle}>Nombres</label>
                  {/* Siempre bloqueado (no solo al reasignar): este modal nunca da
                      de alta un huésped nuevo, siempre apunta a uno ya existente,
                      así que editar el nombre acá pisaría un registro compartido. */}
                  <input value={nombres} onChange={(e) => setNombres(e.target.value)} style={inputStyle} required disabled />
                </div>
                <div style={{ flex: 1, minWidth: 140 }}>
                  <label style={labelStyle}>Apellidos</label>
                  <input value={apellidos} onChange={(e) => setApellidos(e.target.value)} style={inputStyle} required disabled />
                </div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ flex: 1, minWidth: 140 }}>
                  <label style={labelStyle}>Teléfono</label>
                  <input value={telefono} onChange={(e) => setTelefono(e.target.value)} style={inputStyle} disabled={reasignando} />
                </div>
                <div style={{ flex: 1, minWidth: 140 }}>
                  <label style={labelStyle}>Correo</label>
                  <input type="email" value={correo} onChange={(e) => setCorreo(e.target.value)} style={inputStyle} disabled={reasignando} />
                </div>
              </div>
            </div>

            <div style={cardStyle}>
              <p style={cardTitleStyle}>Nacionalidad y facturación</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                <div style={{ width: 150 }}>
                  <label style={labelStyle}>Nacionalidad</label>
                  <select value={nacionalidad} onChange={(e) => setNacionalidad(e.target.value)} style={inputStyle} disabled={reasignando}>
                    <option value="">Sin especificar</option>
                    <option value="peruano">Peruano</option>
                    <option value="extranjero">Extranjero</option>
                  </select>
                </div>
                {nacionalidad === 'extranjero' && (
                  <div style={{ flex: 1, minWidth: 120 }}>
                    <label style={labelStyle}>País de origen</label>
                    <input value={origen} onChange={(e) => setOrigen(e.target.value)} placeholder="Ej. Colombia" style={inputStyle} disabled={reasignando} />
                  </div>
                )}
                <div style={{ flex: 1, minWidth: 140 }}>
                  <label style={labelStyle}>Fecha de nacimiento</label>
                  <input
                    type="date"
                    value={fechaNacimiento}
                    onChange={(e) => setFechaNacimiento(e.target.value)}
                    style={inputStyle}
                    disabled={reasignando}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ width: 150 }}>
                  <label style={labelStyle}>RUC</label>
                  <input value={ruc} onChange={(e) => setRuc(e.target.value)} placeholder="11 dígitos" maxLength={11} style={inputStyle} disabled={reasignando} />
                </div>
                <div style={{ flex: 1, minWidth: 140 }}>
                  <label style={labelStyle}>Razón social</label>
                  <input value={razonSocial} onChange={(e) => setRazonSocial(e.target.value)} style={inputStyle} disabled={reasignando} />
                </div>
              </div>
              <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '6px 0 0' }}>
                RUC y razón social: del propio huésped si pidió factura a su nombre, o de la empresa que paga su
                estadía. Déjalo vacío si no aplica.
              </p>
            </div>
          </div>

          {/* ---------- Estancia + Tarifa ---------- */}
          <div style={gridRowStyle}>
            <div style={cardStyle}>
              <p style={cardTitleStyle}>Estancia</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                <div style={{ width: 110 }}>
                  <label style={labelStyle}>N° personas</label>
                  <input
                    type="number"
                    min={1}
                    value={nroPersonas}
                    onChange={(e) => setNroPersonas(Number(e.target.value))}
                    style={inputStyle}
                    required
                  />
                </div>
                <div style={{ flex: 1, minWidth: 130 }}>
                  <label style={labelStyle}>Tipo de cliente</label>
                  <select
                    value={tipoCliente}
                    onChange={(e) => cambiarTipoCliente(e.target.value as TipoCliente)}
                    style={inputStyle}
                  >
                    <option value="normal">Normal</option>
                    <option value="corporativo">Corporativo</option>
                    <option value="web">Web</option>
                  </select>
                </div>
                <div style={{ width: 110 }}>
                  <label style={labelStyle}>Cantidad de noches</label>
                  <input
                    type="number"
                    min={1}
                    value={nochesTotal}
                    onChange={(e) => cambiarNoches(e.target.value)}
                    style={inputStyle}
                  />
                </div>
              </div>
              <div style={{ marginBottom: 8 }}>
                <label style={labelStyle}>Fecha y hora de check-in</label>
                <input
                  type="text"
                  value={checkinReal ? new Date(checkinReal).toLocaleString('es-PE') : '—'}
                  disabled
                  style={{ ...inputStyle, background: 'var(--surface-2, var(--surface-1))', color: 'var(--text-muted)' }}
                />
                <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>
                  No se puede editar: es el momento real en que ingresó el huésped.
                </p>
              </div>
              <div style={{ marginBottom: 8 }}>
                <label style={labelStyle}>Fecha y hora de salida programada</label>
                <input
                  type="datetime-local"
                  value={checkoutPrevisto}
                  onChange={(e) => cambiarCheckoutPrevisto(e.target.value)}
                  style={inputStyle}
                  required
                />
              </div>
              <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                Noches actuales: {diasActuales}. Al cambiar la cantidad de noches, la salida programada se
                desplaza esa diferencia de días manteniendo la hora que ya tenía -- o edita la fecha/hora de
                salida directamente (ej. adelantarla a hoy a una hora puntual) y las noches se ajustan solas (si
                sale el mismo día del check-in, siempre cuenta como 1 noche). Extender genera el cargo de
                alquiler correspondiente; acortar revierte lo cobrado de más con un ajuste.
              </p>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, marginBottom: 6 }}>
                <input type="checkbox" checked={incluyeDesayuno} onChange={(e) => setIncluyeDesayuno(e.target.checked)} />
                Incluye desayuno (cortesía, no se cobra)
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input type="checkbox" checked={facturable} onChange={(e) => setFacturable(e.target.checked)} />
                Facturable (se le emitirá boleta/factura)
              </label>
            </div>

            <div style={cardStyle}>
              <p style={cardTitleStyle}>Tarifa</p>
              <div style={{ width: 150 }}>
                <label style={labelStyle}>Tarifa/día (S/.)</label>
                <input
                  type="number"
                  min={0}
                  step={0.01}
                  value={tarifaDiaNueva}
                  onChange={(e) => setTarifaDiaNueva(e.target.value)}
                  style={{
                    ...inputStyle,
                    ...(tarifaBajoCosto ? { borderColor: 'var(--danger)' } : {}),
                  }}
                />
              </div>
              <p style={{ fontSize: 11, color: tarifaBajoCosto ? 'var(--danger)' : 'var(--text-muted)', margin: '6px 0 0' }}>
                {precioCosto > 0
                  ? `Precio de costo: S/. ${precioCosto}${tarifaBajoCosto ? ' — la tarifa no puede quedar por debajo de este valor.' : ''}`
                  : 'Este tipo de habitación no tiene un precio de costo configurado.'}
              </p>
              <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '6px 0 0' }}>
                Cambiar la tarifa aplica desde ahora en adelante; no recalcula los cargos ya registrados.
              </p>
            </div>
          </div>

          {/* ---------- Origen y observaciones ---------- */}
          <div style={cardStyle}>
            <p style={cardTitleStyle}>Origen y observaciones</p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              <div style={{ width: 150 }}>
                <label style={labelStyle}>Origen</label>
                <select value={origenReserva} onChange={(e) => setOrigenReserva(e.target.value)} style={inputStyle}>
                  {ORIGENES.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ flex: 1, minWidth: 220 }}>
                <label style={labelStyle}>Observaciones</label>
                <input
                  value={observaciones}
                  onChange={(e) => setObservaciones(e.target.value)}
                  placeholder="Ej. huésped extra no registrado, pidió toallas adicionales..."
                  style={inputStyle}
                />
              </div>
            </div>
          </div>

          {/* ---------- Vehículo y cochera ---------- */}
          <div style={cardStyle}>
            <p style={cardTitleStyle}>Vehículo y cochera</p>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, marginBottom: tieneVehiculo ? 8 : 0 }}>
              <input type="checkbox" checked={tieneVehiculo} onChange={(e) => setTieneVehiculo(e.target.checked)} />
              El huésped tiene vehículo
            </label>
            {tieneVehiculo && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ width: 160 }}>
                  <label style={labelStyle}>Marca</label>
                  <input value={vehiculoMarca} onChange={(e) => setVehiculoMarca(e.target.value)} style={inputStyle} />
                </div>
                <div style={{ width: 140 }}>
                  <label style={labelStyle}>Tipo</label>
                  <select value={vehiculoTipo} onChange={(e) => setVehiculoTipo(e.target.value)} style={inputStyle}>
                    <option value="">Sin especificar</option>
                    {TIPOS_VEHICULO.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ width: 140 }}>
                  <label style={labelStyle}>Placa</label>
                  <input value={vehiculoPlaca} onChange={(e) => setVehiculoPlaca(e.target.value)} style={inputStyle} />
                </div>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <label style={labelStyle}>Cochera</label>
                  <select value={cocheraId} onChange={(e) => setCocheraId(e.target.value)} style={inputStyle}>
                    <option value="">Sin asignar</option>
                    {cocherasSeleccionables.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.numero} ({c.tamano}
                        {c.tipo_vehiculo_permitido ? ` · ${c.tipo_vehiculo_permitido}` : ''}
                        {c.es_externa ? ' · externa' : ''})
                      </option>
                    ))}
                  </select>
                  {cocherasSeleccionables.length === 0 && (
                    <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>
                      No hay cocheras disponibles ahora mismo.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
            <button type="button" onClick={onClose} style={btnSecondary}>
              Cancelar
            </button>
            <button type="submit" disabled={enviando || tarifaBajoCosto} style={btnPrimary}>
              {enviando ? 'Guardando...' : 'Guardar cambios'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function TrasladoHabitacionModal({
  hotelId,
  estadiaId,
  habitacionActualNumero,
  nroPersonas,
  onClose,
  onTrasladado,
}: {
  hotelId: string;
  estadiaId: string;
  habitacionActualNumero: number;
  nroPersonas: number;
  onClose: () => void;
  onTrasladado: () => void;
}) {
  const [habitaciones, setHabitaciones] = useState<HabitacionDisponible[]>([]);
  const [nuevaHabitacionId, setNuevaHabitacionId] = useState('');
  const [habitacionQuedaLimpia, setHabitacionQuedaLimpia] = useState(false);
  const [motivo, setMotivo] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<HabitacionDisponible[]>(`/hoteles/${hotelId}/habitaciones`).then(setHabitaciones).catch(() => {});
  }, [hotelId]);

  const disponibles = habitaciones.filter((h) => h.estado === 'disponible');
  const destino = disponibles.find((h) => h.id === nuevaHabitacionId) ?? null;
  const aforoInsuficiente = !!destino && destino.tipos_habitacion != null && nroPersonas > destino.tipos_habitacion.aforo_max;

  async function confirmar(e: FormEvent) {
    e.preventDefault();
    if (!nuevaHabitacionId) return;
    setEnviando(true);
    setError(null);
    try {
      await api.post(`/hoteles/${hotelId}/estadias/${estadiaId}/trasladar-habitacion`, {
        nuevaHabitacionId,
        habitacionQuedaLimpia,
        motivo: motivo || undefined,
      });
      onTrasladado();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo trasladar la habitación');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <div style={overlayStyle}>
      <div style={{ ...modalStyle, maxWidth: 480 }}>
        <h2 style={{ fontSize: 17, marginBottom: 4 }}>Traslado de habitación</h2>
        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 16px' }}>
          Habitación actual: {habitacionActualNumero}. Se conserva el mismo huésped, saldo e historial de pagos —
          solo cambia la habitación.
        </p>
        {error && <p style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 12 }}>{error}</p>}

        <form onSubmit={confirmar} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={labelStyle}>Nueva habitación</label>
            <select
              value={nuevaHabitacionId}
              onChange={(e) => setNuevaHabitacionId(e.target.value)}
              style={inputStyle}
              required
            >
              <option value="">Selecciona una habitación disponible...</option>
              {disponibles.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.hab_numero} · piso {h.piso}
                  {h.tipos_habitacion ? ` · ${h.tipos_habitacion.nombre}` : ''}
                </option>
              ))}
            </select>
            {disponibles.length === 0 && (
              <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>
                No hay habitaciones disponibles ahora mismo.
              </p>
            )}
            {aforoInsuficiente && destino?.tipos_habitacion && (
              <p style={{ fontSize: 11, color: 'var(--danger)', margin: '4px 0 0' }}>
                Esta habitación admite hasta {destino.tipos_habitacion.aforo_max} persona(s); la estadía tiene{' '}
                {nroPersonas}.
              </p>
            )}
          </div>

          <div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={habitacionQuedaLimpia}
                onChange={(e) => setHabitacionQuedaLimpia(e.target.checked)}
              />
              La habitación {habitacionActualNumero} queda limpia
            </label>
            <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>
              {habitacionQuedaLimpia
                ? `La habitación ${habitacionActualNumero} queda disponible de inmediato.`
                : `La habitación ${habitacionActualNumero} pasará a "limpieza" y se generará una tarea para HK.`}
            </p>
          </div>

          <div>
            <label style={labelStyle}>Motivo (opcional)</label>
            <input
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
              placeholder="Ej. no le gustó la vista"
              style={inputStyle}
            />
          </div>

          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
            <button type="button" onClick={onClose} style={btnSecondary}>
              Cancelar
            </button>
            <button type="submit" disabled={enviando || !nuevaHabitacionId || aforoInsuficiente} style={btnPrimary}>
              {enviando ? 'Trasladando...' : 'Confirmar traslado'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function RegistrarMovimientoForm({
  hotelId,
  estadiaId,
  saldoActual,
  tipoCambio,
  cajaAbierta,
  soloPagoAjuste,
  onRegistrado,
}: {
  hotelId: string;
  estadiaId: string;
  saldoActual: number;
  tipoCambio: TipoCambioVigente | null;
  cajaAbierta: boolean;
  soloPagoAjuste: boolean;
  onRegistrado: (estadia: EstadiaDetalleData) => void;
}) {
  const tiposDisponibles = soloPagoAjuste ? TIPOS_MOVIMIENTO.filter((t) => t === 'pago' || t === 'ajuste') : TIPOS_MOVIMIENTO;
  const [tipo, setTipo] = useState('pago');
  const [monto, setMonto] = useState('');
  const [moneda, setMoneda] = useState<'PEN' | 'USD'>('PEN');
  const [metodoPago, setMetodoPago] = useState('efectivo');
  const [notas, setNotas] = useState('');
  const [productos, setProductos] = useState<ProductoBazar[]>([]);
  const [productoId, setProductoId] = useState('');
  const [tiposDesayuno, setTiposDesayuno] = useState<TipoDesayuno[]>([]);
  const [tipoDesayunoId, setTipoDesayunoId] = useState('');
  const [cantidad, setCantidad] = useState('1');
  const [pagadoAlMomento, setPagadoAlMomento] = useState(true);
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<ProductoBazar[]>(`/hoteles/${hotelId}/productos-bazar`).then(setProductos).catch(() => {});
    api.get<TipoDesayuno[]>(`/hoteles/${hotelId}/tipos-desayuno`).then(setTiposDesayuno).catch(() => {});
  }, [hotelId]);

  const esVentaConCatalogo = tipo === 'consumo_bazar' || tipo === 'desayuno';
  // cargo_mascota es un cobro puntual (ej. mascota no declarada al
  // reservar) distinto del cargo automático por día que ya trae la
  // reserva -- no tiene catálogo (es un monto fijo, no un producto con
  // precio configurable) pero sí se puede pagar al momento igual que
  // bazar/desayuno.
  const permitePagoAlMomento = esVentaConCatalogo || tipo === 'cargo_mascota';
  const productosActivos = productos.filter((p) => p.activo);
  const tiposDesayunoActivos = tiposDesayuno.filter((t) => t.activo);
  const catalogo = tipo === 'consumo_bazar' ? productosActivos : tiposDesayunoActivos;
  const itemId = tipo === 'consumo_bazar' ? productoId : tipoDesayunoId;
  const requiereMetodo = tipo === 'pago' || (permitePagoAlMomento && pagadoAlMomento);

  function cambiarTipo(nuevoTipo: string) {
    setTipo(nuevoTipo);
    if (nuevoTipo === 'cargo_mascota') setMonto('25');
  }
  const montoPEN =
    tipo === 'pago' && moneda === 'USD' && tipoCambio
      ? Number(monto || 0) * Number(tipoCambio.valor_compra)
      : Number(monto || 0);

  function elegirItem(id: string) {
    if (tipo === 'consumo_bazar') setProductoId(id);
    else setTipoDesayunoId(id);
    const item = catalogo.find((p) => p.id === id);
    if (item) setMonto(String(item.precio * (Number(cantidad) || 1)));
  }

  function cambiarCantidad(valor: string) {
    setCantidad(valor);
    const item = catalogo.find((p) => p.id === itemId);
    if (item) setMonto(String(item.precio * (Number(valor) || 1)));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (requiereMetodo && !cajaAbierta) {
      setError('No tienes una caja abierta: ve al módulo Caja y abre tu turno antes de registrar cobros.');
      return;
    }
    if (tipo === 'pago' && moneda === 'USD' && !tipoCambio) {
      setError('No hay un tipo de cambio configurado (Configuración → Tipo de cambio).');
      return;
    }
    if (tipo === 'pago' && montoPEN > saldoActual + 0.01) {
      setError(`El pago no puede ser mayor que la deuda actual (S/. ${saldoActual.toFixed(2)})`);
      return;
    }
    setEnviando(true);
    try {
      const actualizada = await api.post<EstadiaDetalleData>(`/hoteles/${hotelId}/estadias/${estadiaId}/movimientos`, {
        tipo,
        monto: Number(monto),
        moneda: tipo === 'pago' && moneda === 'USD' ? 'USD' : undefined,
        metodoPago: requiereMetodo ? metodoPago : undefined,
        productoId: tipo === 'consumo_bazar' ? productoId : undefined,
        tipoDesayunoId: tipo === 'desayuno' ? tipoDesayunoId : undefined,
        pagadoAlMomento: permitePagoAlMomento ? pagadoAlMomento : undefined,
        cantidad: esVentaConCatalogo ? Number(cantidad) || 1 : undefined,
        notas: notas || undefined,
      });
      setMonto('');
      setMoneda('PEN');
      setNotas('');
      setProductoId('');
      setTipoDesayunoId('');
      setCantidad('1');
      // Esta respuesta ya es la estadía completa y recién recalculada --
      // usarla directo en vez de pedirla de nuevo (como hacía onRegistrado
      // antes, llamando a cargar()) evita duplicar, cada vez que se guarda
      // un pago, un viaje de red completo que ya era redundante.
      onRegistrado(actualizada);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo registrar el movimiento');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      style={{
        background: 'var(--form-bg)',
        border: '1px solid var(--border)',
        borderRadius: 12,
        padding: 16,
        display: 'flex',
        gap: 8,
        alignItems: 'flex-end',
        flexWrap: 'wrap',
      }}
    >
      <div>
        <label style={labelStyle}>Tipo</label>
        <select value={tipo} onChange={(e) => cambiarTipo(e.target.value)} style={inputStyle}>
          {tiposDisponibles.map((t) => (
            <option key={t} value={t}>
              {TIPO_LABEL[t] ?? t}
            </option>
          ))}
        </select>
      </div>
      {esVentaConCatalogo && (
        <div style={{ minWidth: 160 }}>
          <label style={labelStyle}>{tipo === 'consumo_bazar' ? 'Producto' : 'Tipo de desayuno'}</label>
          <select value={itemId} onChange={(e) => elegirItem(e.target.value)} style={inputStyle} required>
            <option value="">Selecciona...</option>
            {catalogo.map((p) => (
              <option key={p.id} value={p.id}>
                {p.nombre} (S/. {p.precio})
              </option>
            ))}
          </select>
          {catalogo.length === 0 && (
            <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>
              {tipo === 'consumo_bazar'
                ? 'No hay productos de bazar configurados (Configuración → Bazar).'
                : 'No hay tipos de desayuno configurados (Configuración → Tipos de desayuno).'}
            </p>
          )}
        </div>
      )}
      {esVentaConCatalogo && (
        <div style={{ width: 80 }}>
          <label style={labelStyle}>Cantidad</label>
          <input
            type="number"
            min={1}
            step={1}
            value={cantidad}
            onChange={(e) => cambiarCantidad(e.target.value)}
            style={inputStyle}
            required
          />
        </div>
      )}
      {tipo === 'pago' && (
        <div style={{ width: 90 }}>
          <label style={labelStyle}>Moneda</label>
          <select value={moneda} onChange={(e) => setMoneda(e.target.value as 'PEN' | 'USD')} style={inputStyle}>
            <option value="PEN">PEN</option>
            <option value="USD">USD</option>
          </select>
        </div>
      )}
      <div style={{ width: 110 }}>
        <label style={labelStyle}>Monto {tipo === 'pago' ? `(${moneda})` : ''}</label>
        <input
          type="number"
          min={0.01}
          step={0.01}
          max={tipo === 'pago' && moneda === 'PEN' ? saldoActual : undefined}
          value={monto}
          onChange={(e) => setMonto(e.target.value)}
          style={inputStyle}
          required
        />
        {tipo === 'pago' && moneda === 'PEN' && (
          <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>
            Máximo: S/. {saldoActual.toFixed(2)}
          </p>
        )}
        {tipo === 'pago' && moneda === 'USD' && (
          <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '4px 0 0' }}>
            {tipoCambio
              ? `≈ S/. ${montoPEN.toFixed(2)} al T.C. compra ${Number(tipoCambio.valor_compra).toFixed(3)} · Máximo: S/. ${saldoActual.toFixed(2)}`
              : 'No hay tipo de cambio configurado (Configuración → Tipo de cambio).'}
          </p>
        )}
      </div>
      {permitePagoAlMomento && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, paddingBottom: 8 }}>
          <input type="checkbox" checked={pagadoAlMomento} onChange={(e) => setPagadoAlMomento(e.target.checked)} />
          Pagó al momento
        </label>
      )}
      {requiereMetodo && (
        <div>
          <label style={labelStyle}>Método</label>
          <select value={metodoPago} onChange={(e) => setMetodoPago(e.target.value)} style={inputStyle}>
            {METODOS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>
      )}
      <div style={{ flex: 1, minWidth: 140 }}>
        <label style={labelStyle}>Notas</label>
        <input
          value={notas}
          onChange={(e) => setNotas(e.target.value)}
          style={inputStyle}
          placeholder={esVentaConCatalogo ? 'Opcional, se agrega a la descripción' : undefined}
        />
      </div>
      <button type="submit" disabled={enviando || (requiereMetodo && !cajaAbierta)} style={btnPrimary}>
        {enviando ? 'Guardando...' : 'Registrar'}
      </button>
      {permitePagoAlMomento && !pagadoAlMomento && (
        <p style={{ fontSize: 11, color: 'var(--text-muted)', width: '100%', margin: 0 }}>
          No pagó al momento: solo se suma a lo que debe, no genera ingreso de caja ahora.
        </p>
      )}
      {soloPagoAjuste && (
        <p style={{ fontSize: 11, color: 'var(--text-muted)', width: '100%', margin: 0 }}>
          Esta estadía ya finalizó: solo se puede registrar un pago o ajuste para saldar la deuda pendiente.
        </p>
      )}
      {requiereMetodo && !cajaAbierta && (
        <p style={{ color: 'var(--egreso)', fontSize: 12, width: '100%', margin: 0 }}>
          No tienes una caja abierta: ve al módulo Caja y abre tu turno antes de registrar cobros.
        </p>
      )}
      {error && <p style={{ color: 'var(--danger)', fontSize: 12, width: '100%' }}>{error}</p>}
    </form>
  );
}

const thStyle: CSSProperties = {
  padding: '6px 8px',
  borderRight: '2px solid var(--table-header-border)',
  borderBottom: '2px solid var(--table-header-border)',
};
const tdStyle: CSSProperties = {
  padding: '8px',
  color: 'var(--text-secondary)',
  borderRight: '2px solid var(--table-border)',
  borderBottom: '2px solid var(--table-border)',
};

const inputStyle: CSSProperties = {
  padding: '8px 10px',
  border: '1px solid var(--border)',
  borderRadius: 'var(--radius)',
  fontSize: 13,
  width: '100%',
  boxSizing: 'border-box',
  background: 'var(--surface-1)',
};

const labelStyle: CSSProperties = {
  fontSize: 11,
  color: 'var(--text-secondary)',
  display: 'block',
  marginBottom: 3,
};

const btnPrimary: CSSProperties = {
  padding: '8px 14px',
  background: 'var(--brand)',
  color: '#fff',
  border: 'none',
  borderRadius: 'var(--radius)',
  fontSize: 13,
  fontWeight: 500,
};

const btnSecondary: CSSProperties = {
  padding: '8px 14px',
  background: 'transparent',
  border: '1px solid var(--border)',
  borderRadius: 'var(--radius)',
  fontSize: 13,
};

const overlayStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'rgba(0,0,0,0.5)',
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'center',
  padding: '40px 16px',
  overflowY: 'auto',
  zIndex: 100,
};

const modalStyle: CSSProperties = {
  background: 'var(--form-bg)',
  border: '1px solid var(--border)',
  borderRadius: 12,
  padding: 24,
  width: '100%',
};

const cardStyle: CSSProperties = {
  border: '1px solid var(--border)',
  borderRadius: 'var(--radius)',
  padding: 14,
  background: 'var(--surface-1)',
};

const cardTitleStyle: CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  color: 'var(--text-secondary)',
  margin: '0 0 10px',
  textTransform: 'uppercase',
  letterSpacing: 0.4,
};
