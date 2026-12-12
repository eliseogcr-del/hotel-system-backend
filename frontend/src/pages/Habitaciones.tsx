import { useEffect, useState, type CSSProperties } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { useHotel } from '../contexts/HotelContext';
import { useIsMobile } from '../hooks/useIsMobile';
import { CheckinRapidoModal } from '../components/CheckinRapidoModal';
import { ReservaFormModal } from '../components/ReservaFormModal';
import { FotosHabitacionModal } from '../components/FotosHabitacionModal';
import { FotosCocheraModal } from '../components/FotosCocheraModal';
import { colorPorOrigen, labelPorOrigen } from '../lib/colorOrigen';

// Aislado en su propio componente a propósito: si el reloj viviera como
// estado del componente Habitaciones (que tiene ~25 habitaciones + cocheras
// + modales), cada tick de 1seg re-renderizaría TODO ese árbol sin motivo,
// corriendo así durante todo un turno de 8h seguidas con la pestaña abierta
// -- un gasto de CPU/memoria continuo e innecesario que no tiene ninguna
// otra pantalla del sistema (reportado como "se cuelga todo" en la PC de
// recepción, con disco/memoria al 100% solo mientras este panel está
// abierto). Aislándolo aquí, el tick de cada segundo solo re-renderiza este
// span chico.
function RelojEnVivo({ isMobile }: { isMobile: boolean }) {
  const [ahora, setAhora] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setAhora(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <span
      style={{
        fontSize: isMobile ? 13 : 15,
        fontWeight: 700,
        color: 'var(--text-primary)',
        textAlign: isMobile ? 'left' : 'center',
      }}
    >
      {ahora.toLocaleString('es-PE', { dateStyle: isMobile ? 'medium' : 'full', timeStyle: 'medium' })}
    </span>
  );
}

type Vista = 'tabla' | 'tarjetas';

type Estado = 'disponible' | 'ocupada' | 'limpieza' | 'mantenimiento' | 'bloqueada';

interface ReservaHoyInfo {
  reservaId: string;
  lineaId: string;
  huesped: string | null;
  origen: string | null;
  creadoPorAgente: boolean;
  checkinPrevisto: string;
}

interface Habitacion {
  id: string;
  hab_numero: number;
  piso: number;
  estado: Estado;
  mantenimiento_planificado: boolean;
  reservaHoy: ReservaHoyInfo | null;
  // Habitación OCUPADA que además ya tiene una reserva de hoy sin check-in
  // esperando (el huésped actual sale, otro entra el mismo día) -- separado
  // de reservaHoy (que es para una habitación libre y dispara el modal de
  // "pasar a estadía" al hacer clic) para no cambiarle el comportamiento
  // del clic a esta habitación, que debe seguir yendo directo al checkout
  // del huésped actual.
  proximaReservaHoy: ReservaHoyInfo | null;
  // Solo viene con valor si la habitación está realmente disponible (sin
  // reservaHoy): días de margen antes de topar con la próxima reserva
  // futura, dentro de una ventana de 30 días. null = ninguna reserva
  // encontrada en esos 30 días (se muestra "Más de 30 días").
  diasHastaProximaReserva: number | null;
  tareaHkEnProceso: {
    tipo: 'limpieza' | 'mantenimiento';
    estado: 'planificado' | 'en_proceso';
    notas: string | null;
  } | null;
  tipos_habitacion: { id: string; nombre: string; aforo_max: number } | null;
  estadiaId: string | null;
  huesped: string | null;
  checkinReal: string | null;
  checkoutPrevisto: string | null;
  tarifaDia: number | null;
  totalAlquiler: number | null;
  totalOtrosServicios: number | null;
  totalPagado: number | null;
  saldo: number | null;
  incluyeDesayuno: boolean;
  notas: string | null;
  notas_operativas: string | null;
  visible_whatsapp: boolean;
  // El listado trae solo si hay foto o no (ver HabitacionesService.
  // listarConEstado()), nunca el base64 de la imagen -- eso se pide aparte,
  // una habitación a la vez, recién al abrir el modal de fotos (ver
  // abrirFotosHabitacion más abajo). Mandar el base64 de las 25
  // habitaciones en cada carga/auto-refresh del dashboard agotaba rápido el
  // ancho de banda gratuito de Render.
  tieneFoto1: boolean;
  tieneFoto2: boolean;
  cocheraNumero: string | null;
  vehiculoTipo: string | null;
  origen: string | null;
  creadoPorAgente: boolean;
}

interface TipoHabitacionPrecios {
  id: string;
  precio_normal: number;
  precio_corporativo: number;
  precio_web: number;
  precio_por_hora: number | null;
  precio_costo: number;
}

interface Cochera {
  id: string;
  numero: string;
  tamano: string;
  tipo_vehiculo_permitido: string | null;
  estado: 'disponible' | 'ocupada';
  es_externa: boolean;
  precio_externa: number;
  notas: string | null;
  // Mismo criterio que Habitacion.tieneFoto1/tieneFoto2 (ver ahí): el
  // listado no trae el base64 de la imagen, solo si existe.
  tieneFoto1: boolean;
  foto1_descripcion: string | null;
  tieneFoto2: boolean;
  foto2_descripcion: string | null;
  ocupante: {
    habNumero: number | null;
    huesped: string | null;
    vehiculo: { marca: string | null; tipo: string | null; placa: string | null } | null;
  } | null;
}

const ESTADO_LABEL: Record<Estado, string> = {
  disponible: 'Disponible',
  ocupada: 'Ocupada',
  limpieza: 'Limpieza',
  mantenimiento: 'Mantenimiento',
  bloqueada: 'Bloqueada',
};

// Colores más intensos/saturados que los tokens globales (var(--estado-bg)),
// pensados solo para esta pantalla (tarjetas grandes y celdas donde el
// color es la señal principal). Mantenimiento se separa deliberadamente de
// Ocupada hacia un naranja puro para que no se confundan a simple vista.
const ESTADO_COLOR_INTENSO: Record<string, { bg: string; border: string; text: string }> = {
  disponible: { bg: '#8fca55', border: '#4c7a19', text: '#173404' },
  ocupada: { bg: '#ef7371', border: '#c8302f', text: '#501313' },
  limpieza: { bg: '#f7c94a', border: '#c97e0a', text: '#412402' },
  mantenimiento: { bg: '#f2954a', border: '#cc5f00', text: '#4a2000' },
  bloqueada: { bg: '#a89ae8', border: '#5347d1', text: '#26215c' },
  reservada: { bg: '#5cbde0', border: '#0f7fa8', text: '#0b3a4a' },
};

const ESTADO_COCHERA_LABEL: Record<Cochera['estado'], string> = {
  disponible: 'Disponible',
  ocupada: 'Ocupada',
};

// Estado del modal de fotos: separado de Habitacion/Cochera a propósito --
// esos ya no traen el base64 de la imagen (ver tieneFoto1/tieneFoto2), así
// que al abrir el modal se pide aparte con GET .../fotos y se guarda acá.
interface FotosHabitacionEstado {
  habitacionId: string;
  habNumero: number;
  tipoNombre: string | null | undefined;
  foto1Url: string | null;
  foto2Url: string | null;
}

interface FotosCocheraEstado {
  cocheraId: string;
  numero: string;
  tamano: 'grande' | 'chica';
  esExterna: boolean;
  foto1Url: string | null;
  foto1Descripcion: string | null;
  foto2Url: string | null;
  foto2Descripcion: string | null;
}

interface ProximaLlegada {
  checkinPrevisto: string;
  habNumero: number;
  tipoHabitacion: string | null;
  huesped: string;
  origen: string;
}

// Fila cruda que devuelve GET /tareas-hk (ver TareasHkService.listar()).
interface TareaHkFila {
  id: string;
  habitacion_id: string;
  tipo: 'limpieza' | 'mantenimiento';
  estado: 'planificado' | 'en_proceso' | 'terminado';
  con_huesped_dentro: boolean;
  habitaciones: { hab_numero: number; piso: number; tipos_habitacion: { nombre: string } | null } | null;
}

// 'sin_necesidad': marcador de TareasHkService.marcarSinMantenimiento() --
// se identifica por tipo='mantenimiento' + estado='terminado' +
// con_huesped_dentro=false, una combinación que el flujo normal (crear +
// iniciar + terminar) no puede producir mientras la habitación sigue
// 'ocupada' (ver el comentario en ese método del backend).
type CategoriaFilaMantenimiento = 'ocupada_sin_tarea' | 'sin_necesidad' | 'mantenimiento_con_huesped' | 'limpieza_o_mantenimiento';

interface FilaMantenimiento {
  habitacionId: string;
  habNumero: number;
  tipoHabitacion: string | null;
  tarea: TareaHkFila | null;
  categoria: CategoriaFilaMantenimiento;
}

function categoriaDeTarea(tarea: TareaHkFila): CategoriaFilaMantenimiento {
  if (tarea.tipo === 'mantenimiento' && tarea.estado === 'terminado' && !tarea.con_huesped_dentro) {
    return 'sin_necesidad';
  }
  if (tarea.tipo === 'mantenimiento' && tarea.con_huesped_dentro) return 'mantenimiento_con_huesped';
  return 'limpieza_o_mantenimiento';
}

// El mismo color que usa esa habitación en el resto del panel
// (ESTADO_COLOR_INTENSO) -- 'ocupada_sin_tarea', 'mantenimiento_con_huesped'
// y 'sin_necesidad' son todas una habitación que sigue 'ocupada' (rojo,
// CLAUDE.md 3.2); 'limpieza_o_mantenimiento' toma el color según el tipo
// real de la tarea (limpieza = amarillo, mantenimiento sin huésped =
// naranja).
function colorDeFila(fila: FilaMantenimiento): { bg: string; border: string; text: string } {
  if (fila.categoria === 'limpieza_o_mantenimiento') {
    return ESTADO_COLOR_INTENSO[fila.tarea?.tipo === 'limpieza' ? 'limpieza' : 'mantenimiento'];
  }
  return ESTADO_COLOR_INTENSO.ocupada;
}

const ORIGEN_LABEL: Record<string, string> = {
  telefono: 'Teléfono',
  whatsapp: 'WhatsApp',
  booking: 'Booking',
  airbnb: 'Airbnb',
  directo: 'Directo',
  walkin: 'Walk-in',
};

// YYYY-MM-DD en hora Lima -- mismo criterio que el resto del frontend
// (Reservas.tsx) para agrupar por día sin desfasarse con la medianoche UTC.
function fechaLimaYMD(iso: string): string {
  const d = new Date(new Date(iso).getTime() - 5 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function hoyLimaYMD(): string {
  return fechaLimaYMD(new Date().toISOString());
}

// HH:MM en hora Lima -- misma conversión que fechaLimaYMD, para mostrar la
// hora de llegada prevista de cada tarjeta.
function horaLima(iso: string): string {
  const d = new Date(new Date(iso).getTime() - 5 * 60 * 60 * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

const DIAS_SEMANA = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

function tituloFechaLima(fechaYMD: string): string {
  const [anio, mes, dia] = fechaYMD.split('-').map(Number);
  const diaSemana = new Date(Date.UTC(anio, mes - 1, dia)).getUTCDay();
  return `${DIAS_SEMANA[diaSemana]} ${dia} de ${MESES[mes - 1]}`;
}

function formatoFechaHora(iso: string | null) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('es-PE', { dateStyle: 'short', timeStyle: 'short' });
}

function formatoMonto(n: number | null) {
  if (n == null) return '—';
  return n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function Habitaciones() {
  const { hotelActual } = useHotel();
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const [habitaciones, setHabitaciones] = useState<Habitacion[]>([]);
  const [tiposHabitacion, setTiposHabitacion] = useState<TipoHabitacionPrecios[]>([]);
  const [cocheras, setCocheras] = useState<Cochera[]>([]);
  const [proximasLlegadas, setProximasLlegadas] = useState<ProximaLlegada[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [checkinHab, setCheckinHab] = useState<Habitacion | null>(null);
  const [reservaModal, setReservaModal] = useState<Habitacion | null>(null);
  const [fotosModal, setFotosModal] = useState<FotosHabitacionEstado | null>(null);
  // Comparten estado entre varias acciones de la misma fila a propósito
  // (notas, mantenimiento, visible en WhatsApp, marcar disponible): mientras
  // cualquiera esté en curso para esa habitación/cochera, se bloquean las
  // demás de la misma fila -- evita pisarse entre dos acciones a la vez y
  // le da feedback visual de "procesando" a los controles que antes no
  // tenían ninguno.
  const [accionandoHabId, setAccionandoHabId] = useState<string | null>(null);
  const [accionandoCocheraId, setAccionandoCocheraId] = useState<string | null>(null);
  const [fotosCocheraModal, setFotosCocheraModal] = useState<FotosCocheraEstado | null>(null);
  const [precioMascotaDia, setPrecioMascotaDia] = useState(0);
  const [horaCheckoutHotel, setHoraCheckoutHotel] = useState<string | undefined>(undefined);
  const [modo24h, setModo24h] = useState(false);
  const [vista, setVista] = useState<Vista>(
    () => (localStorage.getItem('habitaciones_vista') as Vista | null) ?? 'tabla',
  );
  // Gatea SOLO el auto-refresh por tiempo (cada 5 min, ver el setInterval
  // más abajo) -- un check-in/reserva/marcar-disponible/mantenimiento
  // siempre recarga la tabla de una (llaman a cargar() directo, no a
  // cargarSiAutomatico()), sin importar este valor, porque eso es
  // tráfico "gratis" (proporcional a una acción real que ya se hizo) y
  // el usuario espera ver el resultado al toque.
  //
  // Por defecto en false (antes estaba en true): el refresh automático
  // por tiempo es justo lo que agotó la cuota gratuita de Egress de
  // Supabase (ver CLAUDE.md sección 7 y sql/migracion_tiene_foto_generada.sql)
  // -- aunque ya no manda fotos, sigue siendo tráfico que no corresponde
  // a ninguna acción real de nadie, 288 veces al día por cada pestaña
  // abierta. El botón "Refrescar" siempre está disponible para pedirlo a
  // mano.
  const [actualizacionAutomatica, setActualizacionAutomatica] = useState<boolean>(
    () => localStorage.getItem('habitaciones_auto_refresh') === 'true',
  );

  function cambiarVista(v: Vista) {
    setVista(v);
    localStorage.setItem('habitaciones_vista', v);
  }

  function cambiarActualizacionAutomatica(v: boolean) {
    setActualizacionAutomatica(v);
    localStorage.setItem('habitaciones_auto_refresh', String(v));
  }

  // Sin cron real en el backend, procesar-salidas-vencidas (ver
  // EstadiasService.procesarSalidasVencidas(): extiende sola una salida
  // vencida por más de 5 horas) solo se disparaba cuando alguien cargaba o
  // refrescaba este panel -- si nadie lo miraba justo pasadas esas 5 horas
  // (ej. a las 17:00 con checkout estándar a las 12:00), quedaba sin
  // procesar hasta el próximo refresco por otro motivo. Este timer llama a
  // cargarSiAutomatico() cada 5 minutos (mismo toggle "Actualizar
  // automáticamente" que ya respetan las demás recargas) para que se
  // dispare cerca de la hora real sin depender de que alguien haga clic.
  useEffect(() => {
    const t = setInterval(cargarSiAutomatico, 5 * 60 * 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actualizacionAutomatica, hotelActual]);

  async function cargar() {
    if (!hotelActual) return;
    setLoading(true);
    setError(null);
    // Sin cron real en el backend: cada vez que se abre/recarga este panel
    // se le pide al backend que extienda automáticamente las estadías cuya
    // salida programada ya venció hace más de 5 horas sin checkout ni
    // ampliación (y sea exactamente la hora de checkout estándar del hotel,
    // ver EstadiasService.procesarSalidasVencidas()). No se espera (antes
    // bloqueaba la carga del panel entero un viaje de red completo) -- el
    // caso que corrige es raro, y si justo se procesa mientras se pide
    // /habitaciones, el próximo refresh ya lo muestra al día.
    api.post(`/hoteles/${hotelActual.hotelId}/estadias/procesar-salidas-vencidas`).catch(() => {});

    api
      .get<Habitacion[]>(`/hoteles/${hotelActual.hotelId}/habitaciones`)
      .then(setHabitaciones)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Error al cargar'))
      .finally(() => setLoading(false));
    api
      .get<TipoHabitacionPrecios[]>(`/hoteles/${hotelActual.hotelId}/tipos-habitacion`)
      .then(setTiposHabitacion)
      .catch(() => {});
    api
      .get<Cochera[]>(`/hoteles/${hotelActual.hotelId}/cocheras`)
      .then(setCocheras)
      .catch(() => {});
    api
      .get<ProximaLlegada[]>(`/hoteles/${hotelActual.hotelId}/reservas/proximas-llegadas`)
      .then(setProximasLlegadas)
      .catch(() => {});
    api
      .get<{ precio_mascota: number; hora_checkout: string; modo_24h: boolean }>(`/hoteles/${hotelActual.hotelId}`)
      .then((h) => {
        setPrecioMascotaDia(Number(h.precio_mascota ?? 0));
        setHoraCheckoutHotel(h.hora_checkout?.slice(0, 5));
        setModo24h(!!h.modo_24h);
      })
      .catch(() => {});
  }

  useEffect(() => {
    cargar();
  }, [hotelActual]);

  function cargarSiAutomatico() {
    if (actualizacionAutomatica) cargar();
  }

  async function guardarNotas(hab: Habitacion, notas: string) {
    if (!hotelActual || !hab.estadiaId || accionandoHabId) return;
    setAccionandoHabId(hab.id);
    try {
      await api.patch(`/hoteles/${hotelActual.hotelId}/estadias/${hab.estadiaId}/notas`, { notas });
      setHabitaciones((prev) => prev.map((h) => (h.id === hab.id ? { ...h, notas } : h)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron guardar las notas');
    } finally {
      setAccionandoHabId(null);
    }
  }

  // Igual que ActualizarEstadiaDto.incluyeDesayuno desde el modal de editar
  // estadía -- se expone acá para poder marcarlo/desmarcarlo de un vistazo
  // desde la sección "Planificación de Desayunos" sin entrar al detalle.
  async function guardarIncluyeDesayuno(hab: Habitacion, incluyeDesayuno: boolean) {
    if (!hotelActual || !hab.estadiaId || accionandoHabId) return;
    setAccionandoHabId(hab.id);
    try {
      await api.patch(`/hoteles/${hotelActual.hotelId}/estadias/${hab.estadiaId}`, { incluyeDesayuno });
      setHabitaciones((prev) => prev.map((h) => (h.id === hab.id ? { ...h, incluyeDesayuno } : h)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo guardar el desayuno');
    } finally {
      setAccionandoHabId(null);
    }
  }

  // Nota de la habitación en sí (no ligada a la estadía): la única forma de
  // dejar un aviso operativo ("faltan toallas") cuando está disponible, sin
  // huésped ni tarea HK en curso.
  async function guardarNotasHabitacion(hab: Habitacion, notas: string) {
    if (!hotelActual || accionandoHabId) return;
    setAccionandoHabId(hab.id);
    try {
      await api.patch(`/hoteles/${hotelActual.hotelId}/habitaciones/${hab.id}/notas`, { notas });
      // .trim() para que el estado local en pantalla quede igual que lo que
      // el backend terminó guardando (ActualizarNotas también hace trim),
      // y no se vea distinto hasta el próximo refresh.
      setHabitaciones((prev) =>
        prev.map((h) => (h.id === hab.id ? { ...h, notas_operativas: notas.trim() || null } : h)),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron guardar las notas');
    } finally {
      setAccionandoHabId(null);
    }
  }

  // Ocupar/liberar una cochera a mano (ej. auto de un cliente externo o del
  // personal) sin que esté ligada a ninguna habitación -- el backend
  // rechaza el cambio si la cochera sí está asignada a una estadía en curso
  // (ver ConfiguracionService.actualizarCocheraOperativo()), así que este
  // control solo se muestra cuando `c.ocupante` es null.
  async function cambiarEstadoCochera(cochera: Cochera, ocupada: boolean) {
    if (!hotelActual || accionandoCocheraId) return;
    setAccionandoCocheraId(cochera.id);
    const estado = ocupada ? 'ocupada' : 'disponible';
    try {
      await api.patch(`/hoteles/${hotelActual.hotelId}/cocheras/${cochera.id}/operativo`, { estado });
      setCocheras((prev) => prev.map((c) => (c.id === cochera.id ? { ...c, estado } : c)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo cambiar el estado de la cochera');
    } finally {
      setAccionandoCocheraId(null);
    }
  }

  async function guardarNotasCochera(cochera: Cochera, notas: string) {
    if (!hotelActual || accionandoCocheraId) return;
    setAccionandoCocheraId(cochera.id);
    try {
      await api.patch(`/hoteles/${hotelActual.hotelId}/cocheras/${cochera.id}/operativo`, { notas });
      setCocheras((prev) => prev.map((c) => (c.id === cochera.id ? { ...c, notas: notas || null } : c)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron guardar las notas');
    } finally {
      setAccionandoCocheraId(null);
    }
  }

  async function alternarMantenimientoPlanificado(hab: Habitacion) {
    if (!hotelActual || hab.estado !== 'ocupada' || accionandoHabId) return;
    setAccionandoHabId(hab.id);
    const nuevo = !hab.mantenimiento_planificado;
    try {
      await api.patch(`/hoteles/${hotelActual.hotelId}/habitaciones/${hab.id}/mantenimiento`, {
        activar: nuevo,
      });
      setHabitaciones((prev) =>
        prev.map((h) => (h.id === hab.id ? { ...h, mantenimiento_planificado: nuevo } : h)),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo actualizar');
    } finally {
      setAccionandoHabId(null);
    }
  }

  // A voluntad del recepcionista, editable en cualquier momento: si está en
  // false, el agente de WhatsApp nunca ofrece esta habitación aunque esté
  // realmente disponible (política comercial del hotel).
  async function alternarVisibleWhatsapp(hab: Habitacion) {
    if (!hotelActual || accionandoHabId) return;
    setAccionandoHabId(hab.id);
    const nuevo = !hab.visible_whatsapp;
    try {
      await api.patch(`/hoteles/${hotelActual.hotelId}/habitaciones/${hab.id}/visible-whatsapp`, {
        visible: nuevo,
      });
      setHabitaciones((prev) => prev.map((h) => (h.id === hab.id ? { ...h, visible_whatsapp: nuevo } : h)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo actualizar');
    } finally {
      setAccionandoHabId(null);
    }
  }

  async function marcarDisponible(hab: Habitacion) {
    if (!hotelActual || accionandoHabId) return;
    setAccionandoHabId(hab.id);
    try {
      await api.patch(`/hoteles/${hotelActual.hotelId}/habitaciones/${hab.id}/marcar-disponible`);
      cargar();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo marcar disponible');
    } finally {
      setAccionandoHabId(null);
    }
  }

  // El listado de habitaciones/cocheras no trae el base64 de las fotos (ver
  // tieneFoto1/tieneFoto2) -- se pide recién acá, al abrir el modal de UNA
  // sola habitación/cochera, para no cargar el ancho de banda gratuito de
  // Render con imágenes que la mayoría de las veces nadie va a mirar.
  async function abrirFotosHabitacion(h: Habitacion) {
    if (!hotelActual) return;
    try {
      const fotos = await api.get<{ foto1_url: string | null; foto2_url: string | null }>(
        `/hoteles/${hotelActual.hotelId}/habitaciones/${h.id}/fotos`,
      );
      setFotosModal({
        habitacionId: h.id,
        habNumero: h.hab_numero,
        tipoNombre: h.tipos_habitacion?.nombre,
        foto1Url: fotos.foto1_url,
        foto2Url: fotos.foto2_url,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron cargar las fotos');
    }
  }

  async function abrirFotosCochera(c: Cochera) {
    if (!hotelActual) return;
    try {
      const fotos = await api.get<{
        foto1_url: string | null;
        foto1_descripcion: string | null;
        foto2_url: string | null;
        foto2_descripcion: string | null;
      }>(`/hoteles/${hotelActual.hotelId}/cocheras/${c.id}/fotos`);
      setFotosCocheraModal({
        cocheraId: c.id,
        numero: c.numero,
        tamano: c.tamano as 'grande' | 'chica',
        esExterna: c.es_externa,
        foto1Url: fotos.foto1_url,
        foto1Descripcion: fotos.foto1_descripcion,
        foto2Url: fotos.foto2_url,
        foto2Descripcion: fotos.foto2_descripcion,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron cargar las fotos');
    }
  }

  function preciosDe(tipoId: string | undefined): TipoHabitacionPrecios | null {
    if (!tipoId) return null;
    return tiposHabitacion.find((t) => t.id === tipoId) ?? null;
  }

  function etiquetaEstado(h: Habitacion): string {
    if (h.reservaHoy) return 'Reservada';
    // tareaHkEnProceso también puede traer una tarea apenas 'planificado'
    // (para mostrar su nota antes de que HK le dé Iniciar, ver
    // HabitacionesService) -- el texto "En proceso de X" solo debe salir
    // cuando de verdad está en_proceso, si no un checkout recién hecho
    // (habitación en 'limpieza' con su tarea todavía sin iniciar) diría
    // "en proceso" sin que nadie haya empezado nada.
    if (
      h.tareaHkEnProceso?.tipo === 'limpieza' &&
      h.tareaHkEnProceso?.estado === 'en_proceso' &&
      h.estado === 'limpieza'
    )
      return 'En proceso de limpieza';
    if (
      h.tareaHkEnProceso?.tipo === 'mantenimiento' &&
      h.tareaHkEnProceso?.estado === 'en_proceso' &&
      h.estado === 'ocupada'
    )
      return 'En proceso de mantenimiento';
    return ESTADO_LABEL[h.estado];
  }

  // Color a usar para pintar la fila/tarjeta: si hay una reserva para hoy
  // sin check-in todavía, el celeste "reservada" manda sobre el estado
  // real (que en ese caso siempre es 'disponible').
  function colorEstado(h: Habitacion): string {
    return h.reservaHoy ? 'reservada' : h.estado;
  }

  if (!hotelActual) return <p style={{ color: 'var(--text-muted)' }}>Cargando hotel...</p>;
  // Solo la carga inicial reemplaza toda la pantalla; las recargas
  // posteriores (acciones, botón Refrescar) mantienen la tabla visible y
  // solo muestran el aviso "Actualizando..." de abajo -- antes cualquier
  // recarga la blanqueaba entera, cortando lo que se estaba haciendo.
  if (loading && habitaciones.length === 0) {
    return <p style={{ color: 'var(--text-muted)' }}>Cargando habitaciones...</p>;
  }
  if (error && habitaciones.length === 0) return <p style={{ color: 'var(--danger)' }}>{error}</p>;

  return (
    <div>
      <div
        style={
          isMobile
            ? { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 16 }
            : { display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'baseline', marginBottom: 16 }
        }
      >
        <h1 style={{ fontSize: 20 }}>Habitaciones</h1>
        <RelojEnVivo isMobile={isMobile} />
        {!isMobile && <span />}
      </div>

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 16,
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 16,
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, fontSize: 12, color: 'var(--text-secondary)' }}>
          {(Object.keys(ESTADO_LABEL) as Estado[]).map((estado) => (
            <span key={estado} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background: ESTADO_COLOR_INTENSO[estado].border,
                  display: 'inline-block',
                }}
              />
              {ESTADO_LABEL[estado]}
            </span>
          ))}
          <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: ESTADO_COLOR_INTENSO.reservada.border,
                display: 'inline-block',
              }}
            />
            Reservada (hay que pasar a estadía)
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <label
            style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}
            title="Solo afecta la actualización por tiempo (cada 5 min). Un check-in, reserva, mantenimiento o 'marcar disponible' siempre refresca la lista al toque, esté marcada o no."
          >
            <input
              type="checkbox"
              checked={actualizacionAutomatica}
              onChange={(e) => cambiarActualizacionAutomatica(e.target.checked)}
            />
            Actualizar automáticamente (cada 5 min)
          </label>
          <button
            type="button"
            onClick={cargar}
            disabled={loading}
            title="Volver a cargar la lista de habitaciones"
            style={{
              padding: '6px 10px',
              fontSize: 12,
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius)',
              background: 'var(--surface-1)',
              color: 'var(--text-secondary)',
              cursor: loading ? 'default' : 'pointer',
            }}
          >
            {loading ? 'Actualizando...' : '🔄 Refrescar'}
          </button>
        </div>

        <div style={{ display: 'flex', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
          <button
            onClick={() => cambiarVista('tabla')}
            style={{
              padding: '6px 12px',
              fontSize: 12,
              border: 'none',
              cursor: 'pointer',
              background: vista === 'tabla' ? 'var(--brand)' : 'var(--surface-1)',
              color: vista === 'tabla' ? '#fff' : 'var(--text-secondary)',
            }}
          >
            Tabla
          </button>
          <button
            onClick={() => cambiarVista('tarjetas')}
            style={{
              padding: '6px 12px',
              fontSize: 12,
              border: 'none',
              cursor: 'pointer',
              background: vista === 'tarjetas' ? 'var(--brand)' : 'var(--surface-1)',
              color: vista === 'tarjetas' ? '#fff' : 'var(--text-secondary)',
            }}
          >
            Tarjetas
          </button>
        </div>
      </div>

      {error && <p style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 12 }}>{error}</p>}

      {vista === 'tabla' && (
      <>
      <div
        style={{
          overflow: 'auto',
          maxHeight: isMobile ? 'calc(100vh - 300px)' : 'calc(100vh - 260px)',
          border: '1px solid var(--border)',
          borderRadius: 12,
        }}
      >
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, minWidth: 1400 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--text-secondary)', fontSize: 11 }}>
              <th style={thStyle}>Acciones</th>
              <th style={thStyle}>N°</th>
              <th style={thStyle}>Tipo</th>
              <th style={thStyle}>Estado</th>
              <th style={thStyle}>Huésped</th>
              <th style={thStyle}>Check-in real</th>
              <th style={thStyle}>Salida programada</th>
              <th style={thStyle}>Alquiler</th>
              <th style={thStyle}>Otros servicios</th>
              <th style={thStyle}>Pagado</th>
              <th style={thStyle}>Adeudado</th>
              <th style={thStyle}>Tarifa/día</th>
              <th style={thStyle}>Notas</th>
              <th style={thStyle}>¿Mantenim.?</th>
              <th style={{ ...thStyle, borderRight: 'none' }} title="Si está apagado, el agente de WhatsApp no ofrece esta habitación">
                WhatsApp
              </th>
            </tr>
          </thead>
          <tbody>
            {habitaciones.map((h, i) => (
              <tr
                key={h.id}
                style={{
                  borderTop: '1px solid var(--border-strong)',
                  background: i % 2 === 1 ? 'var(--surface-1)' : 'transparent',
                }}
              >
                <td style={tdStyle}>
                  {h.reservaHoy ? (
                    <button onClick={() => setReservaModal(h)} style={linkBtnStyle}>
                      Ver reserva
                    </button>
                  ) : (
                    h.estado === 'disponible' && (
                      <button onClick={() => setCheckinHab(h)} style={linkBtnStyle}>
                        Check-in
                      </button>
                    )
                  )}
                  {h.estado === 'ocupada' && h.estadiaId && (
                    <Link to={`/estadias/${h.estadiaId}`} style={linkBtnStyle}>
                      Check-out
                    </Link>
                  )}
                  {(h.estado === 'limpieza' || h.estado === 'mantenimiento') && (
                    <button
                      onClick={() => marcarDisponible(h)}
                      disabled={accionandoHabId === h.id}
                      style={{ ...linkBtnStyle, opacity: accionandoHabId === h.id ? 0.5 : 1 }}
                      title="Usar solo si HK ya terminó pero se le olvidó cerrar la tarea"
                    >
                      {accionandoHabId === h.id ? 'Procesando...' : 'Marcar disponible'}
                    </button>
                  )}
                  {h.estado === 'ocupada' && !h.estadiaId && (
                    <button
                      onClick={() => marcarDisponible(h)}
                      disabled={accionandoHabId === h.id}
                      style={{ ...linkBtnStyle, opacity: accionandoHabId === h.id ? 0.5 : 1 }}
                      title='Habitación "ocupada" sin ninguna estadía real en curso (ej. una tarea de mantenimiento con huésped dentro que quedó colgada de un huésped anterior) -- no hay checkout que hacer, esto la libera'
                    >
                      {accionandoHabId === h.id ? 'Procesando...' : 'Marcar disponible'}
                    </button>
                  )}
                  <button
                    onClick={() => abrirFotosHabitacion(h)}
                    style={linkBtnStyle}
                    title={h.tieneFoto1 || h.tieneFoto2 ? 'Ver fotos de la habitación' : 'Subir foto de la habitación'}
                  >
                    📷 Fotos
                  </button>
                </td>
                <td style={{ ...tdStyle, fontWeight: 500, color: 'var(--text-primary)' }}>{h.hab_numero}</td>
                <td style={tdStyle}>{h.tipos_habitacion?.nombre ?? '—'}</td>
                <td style={tdStyle}>
                  <span
                    style={{
                      background: ESTADO_COLOR_INTENSO[colorEstado(h)].bg,
                      color: ESTADO_COLOR_INTENSO[colorEstado(h)].text,
                      fontWeight: 700,
                      padding: '2px 8px',
                      borderRadius: 999,
                      fontSize: 11,
                    }}
                  >
                    {etiquetaEstado(h)}
                  </span>
                </td>
                <td style={tdStyle}>
                  <div>{h.huesped ?? h.reservaHoy?.huesped ?? ''}</div>
                  {h.proximaReservaHoy && (
                    <button
                      onClick={() => setReservaModal(h)}
                      style={{ ...linkBtnStyle, display: 'block', marginTop: 2, whiteSpace: 'nowrap' }}
                      title={`Ver la reserva -- ${h.proximaReservaHoy.huesped ?? '—'}, sin check-in todavía`}
                    >
                      🔜 Reserva {horaLima(h.proximaReservaHoy.checkinPrevisto)}
                    </button>
                  )}
                </td>
                <td style={tdStyle}>{h.huesped ? formatoFechaHora(h.checkinReal) : ''}</td>
                <td style={tdStyle}>{h.huesped ? formatoFechaHora(h.checkoutPrevisto) : ''}</td>
                <td style={tdStyle}>{h.huesped ? formatoMonto(h.totalAlquiler) : ''}</td>
                <td style={tdStyle}>{h.huesped ? formatoMonto(h.totalOtrosServicios) : ''}</td>
                <td style={tdStyle}>{h.huesped ? formatoMonto(h.totalPagado) : ''}</td>
                <td
                  style={{
                    ...tdStyle,
                    ...(h.huesped && h.saldo != null && h.saldo > 0
                      ? { background: ESTADO_COLOR_INTENSO.ocupada.bg, color: ESTADO_COLOR_INTENSO.ocupada.text, fontWeight: 700 }
                      : {}),
                  }}
                >
                  {h.huesped ? formatoMonto(h.saldo) : ''}
                </td>
                <td style={tdStyle}>{h.huesped ? formatoMonto(h.tarifaDia) : ''}</td>
                <td style={tdStyle}>
                  {h.huesped ? (
                    <NotasCelda notas={h.notas ?? ''} onGuardar={(n) => guardarNotas(h, n)} />
                  ) : h.tareaHkEnProceso?.notas ? (
                    <span style={{ color: 'var(--nota-texto)', fontWeight: 700, fontStyle: 'italic' }}>
                      {h.tareaHkEnProceso.notas}
                    </span>
                  ) : (
                    <NotasCelda notas={h.notas_operativas ?? ''} onGuardar={(n) => guardarNotasHabitacion(h, n)} />
                  )}
                </td>
                <td style={{ ...tdStyle, textAlign: 'center' }}>
                  <input
                    type="checkbox"
                    checked={h.mantenimiento_planificado}
                    disabled={h.estado !== 'ocupada' || accionandoHabId === h.id}
                    title={
                      accionandoHabId === h.id
                        ? 'Procesando...'
                        : h.estado !== 'ocupada'
                          ? 'Solo se puede marcar mientras la habitación está ocupada'
                          : ''
                    }
                    style={{ cursor: accionandoHabId === h.id ? 'wait' : undefined }}
                    onChange={() => alternarMantenimientoPlanificado(h)}
                  />
                </td>
                <td style={{ ...tdStyle, textAlign: 'center', borderRight: 'none' }}>
                  <input
                    type="checkbox"
                    checked={h.visible_whatsapp}
                    disabled={accionandoHabId === h.id}
                    title={accionandoHabId === h.id ? 'Procesando...' : 'El agente de WhatsApp la ofrece cuando está marcado'}
                    style={{ cursor: accionandoHabId === h.id ? 'wait' : undefined }}
                    onChange={() => alternarVisibleWhatsapp(h)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {habitaciones.length === 0 && (
        <p style={{ color: 'var(--text-muted)' }}>No hay habitaciones registradas.</p>
      )}

      {cocheras.length > 0 && (
        <div style={{ marginTop: 28 }}>
          <h2 style={{ fontSize: 16, marginBottom: 10 }}>Cocheras</h2>
          <div style={{ overflow: 'auto', border: '1px solid var(--border)', borderRadius: 12 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, minWidth: 700 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: 'var(--text-secondary)', fontSize: 11 }}>
                  <th style={thStyle}>N°</th>
                  <th style={thStyle}>Tamaño</th>
                  <th style={thStyle}>Tipo permitido</th>
                  <th style={{ ...thStyle, textAlign: 'center' }}>Estado</th>
                  <th style={thStyle}>Habitación</th>
                  <th style={thStyle}>Huésped</th>
                  <th style={thStyle}>Vehículo</th>
                  <th style={{ ...thStyle, borderRight: 'none' }}>Notas</th>
                </tr>
              </thead>
              <tbody>
                {cocheras.map((c, i) => (
                  <tr
                    key={c.id}
                    style={{
                      borderTop: '1px solid var(--border-strong)',
                      background: i % 2 === 1 ? 'var(--surface-1)' : 'transparent',
                    }}
                  >
                    <td style={{ ...tdStyle, fontWeight: 500, color: 'var(--text-primary)' }}>{c.numero}</td>
                    <td style={tdStyle}>
                      {c.tamano}
                      {c.es_externa ? ' · externa' : ''}
                    </td>
                    <td style={tdStyle}>{c.tipo_vehiculo_permitido ?? '—'}</td>
                    <td style={{ ...tdStyle, textAlign: 'center' }}>
                      {c.ocupante ? (
                        <span
                          style={{
                            background: ESTADO_COLOR_INTENSO[c.estado].bg,
                            color: ESTADO_COLOR_INTENSO[c.estado].text,
                            fontWeight: 700,
                            padding: '2px 8px',
                            borderRadius: 999,
                            fontSize: 11,
                          }}
                        >
                          {ESTADO_COCHERA_LABEL[c.estado]}
                        </span>
                      ) : (
                        <input
                          type="checkbox"
                          checked={c.estado === 'ocupada'}
                          disabled={accionandoCocheraId === c.id}
                          onChange={(e) => cambiarEstadoCochera(c, e.target.checked)}
                          title={accionandoCocheraId === c.id ? 'Procesando...' : 'Ocupar/liberar esta cochera a mano (sin ligarla a ninguna habitación, ej. auto de un cliente externo o del personal)'}
                          style={{ ...checkboxGrandeStyle, cursor: accionandoCocheraId === c.id ? 'wait' : checkboxGrandeStyle.cursor }}
                        />
                      )}
                    </td>
                    <td style={tdStyle}>{c.ocupante?.habNumero ?? ''}</td>
                    <td style={tdStyle}>{c.ocupante?.huesped ?? ''}</td>
                    <td style={tdStyle}>
                      {c.ocupante?.vehiculo
                        ? [c.ocupante.vehiculo.marca, c.ocupante.vehiculo.tipo, c.ocupante.vehiculo.placa]
                            .filter(Boolean)
                            .join(' · ')
                        : ''}
                    </td>
                    <td style={{ ...tdStyle, borderRight: 'none' }}>
                      <NotasCelda notas={c.notas ?? ''} onGuardar={(n) => guardarNotasCochera(c, n)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      </>
      )}

      {vista === 'tarjetas' && (
        <VistaTarjetas
          habitaciones={habitaciones}
          cocheras={cocheras}
          onClickHabitacion={(h) => {
            if (h.reservaHoy) setReservaModal(h);
            else if (h.estado === 'disponible') setCheckinHab(h);
            else if (h.estado === 'ocupada' && h.estadiaId) navigate(`/estadias/${h.estadiaId}`);
          }}
          onClickCochera={(c) => {
            if (c.estado !== 'ocupada' || !c.ocupante?.habNumero) return;
            const hab = habitaciones.find((h) => h.hab_numero === c.ocupante!.habNumero);
            if (hab?.estadiaId) navigate(`/estadias/${hab.estadiaId}`);
          }}
          onClickProximaReserva={(h) => setReservaModal(h)}
          onClickFotos={abrirFotosHabitacion}
          onGuardarNotas={guardarNotas}
          onGuardarNotasHabitacion={guardarNotasHabitacion}
          onCambiarEstadoCochera={cambiarEstadoCochera}
          onGuardarNotasCochera={guardarNotasCochera}
          onClickFotosCochera={abrirFotosCochera}
        />
      )}

      <ProximasLlegadas llegadas={proximasLlegadas} />

      <SeccionMantenimientoLimpieza
        hotelId={hotelActual.hotelId}
        habitaciones={habitaciones}
        onCambio={cargar}
      />

      <SeccionPlanificacionDesayunos
        habitaciones={habitaciones}
        onGuardarNotas={guardarNotas}
        onGuardarDesayuno={guardarIncluyeDesayuno}
        accionandoHabId={accionandoHabId}
      />

      {checkinHab && (
        <CheckinRapidoModal
          hotelId={hotelActual.hotelId}
          habitacionId={checkinHab.id}
          habNumero={checkinHab.hab_numero}
          habTipo={checkinHab.tipos_habitacion?.nombre}
          precios={preciosDe(checkinHab.tipos_habitacion?.id)}
          horaCheckoutHotel={horaCheckoutHotel}
          modo24h={modo24h}
          onClose={() => setCheckinHab(null)}
          onCreado={cargar}
        />
      )}

      {fotosModal && (
        <FotosHabitacionModal
          hotelId={hotelActual.hotelId}
          habitacionId={fotosModal.habitacionId}
          habNumero={fotosModal.habNumero}
          tipoNombre={fotosModal.tipoNombre}
          foto1Url={fotosModal.foto1Url}
          foto2Url={fotosModal.foto2Url}
          onClose={() => setFotosModal(null)}
          onGuardado={(fotos) =>
            setHabitaciones((prev) =>
              prev.map((h) =>
                h.id === fotosModal.habitacionId
                  ? { ...h, tieneFoto1: !!fotos.foto1_url, tieneFoto2: !!fotos.foto2_url }
                  : h,
              ),
            )
          }
        />
      )}

      {fotosCocheraModal && (
        <FotosCocheraModal
          hotelId={hotelActual.hotelId}
          cocheraId={fotosCocheraModal.cocheraId}
          numero={fotosCocheraModal.numero}
          tamano={fotosCocheraModal.tamano}
          esExterna={fotosCocheraModal.esExterna}
          foto1Url={fotosCocheraModal.foto1Url}
          foto1Descripcion={fotosCocheraModal.foto1Descripcion}
          foto2Url={fotosCocheraModal.foto2Url}
          foto2Descripcion={fotosCocheraModal.foto2Descripcion}
          onClose={() => setFotosCocheraModal(null)}
          onGuardado={(fotos) =>
            setCocheras((prev) =>
              prev.map((c) =>
                c.id === fotosCocheraModal.cocheraId
                  ? {
                      ...c,
                      tieneFoto1: !!fotos.foto1_url,
                      foto1_descripcion: fotos.foto1_descripcion,
                      tieneFoto2: !!fotos.foto2_url,
                      foto2_descripcion: fotos.foto2_descripcion,
                    }
                  : c,
              ),
            )
          }
        />
      )}

      {reservaModal &&
        (() => {
          // reservaHoy es para una habitación disponible (dispara "pasar a
          // estadía"); proximaReservaHoy es la misma info pero para una
          // habitación ocupada que ya tiene otra reserva de hoy esperando
          // (ver badge "🔜 Reserva HH:MM") -- nunca vienen los dos a la vez
          // para la misma habitación, así que se puede abrir el mismo modal
          // con cualquiera de las dos.
          const infoReserva = reservaModal.reservaHoy ?? reservaModal.proximaReservaHoy;
          if (!infoReserva) return null;
          return (
            <ReservaFormModal
              hotelId={hotelActual.hotelId}
              habitacionId={reservaModal.id}
              habNumero={reservaModal.hab_numero}
              aforoMax={reservaModal.tipos_habitacion?.aforo_max ?? 0}
              tarifaSugerida={preciosDe(reservaModal.tipos_habitacion?.id)?.precio_normal ?? 0}
              precioMascotaDia={precioMascotaDia}
              horaCheckoutHotel={horaCheckoutHotel}
              modo24h={modo24h}
              modo="editar"
              reservaId={infoReserva.reservaId}
              lineaId={infoReserva.lineaId}
              onClose={() => setReservaModal(null)}
              onGuardado={cargar}
            />
          );
        })()}
    </div>
  );
}

function VistaTarjetas({
  habitaciones,
  cocheras,
  onClickHabitacion,
  onClickCochera,
  onClickProximaReserva,
  onClickFotos,
  onGuardarNotas,
  onGuardarNotasHabitacion,
  onCambiarEstadoCochera,
  onGuardarNotasCochera,
  onClickFotosCochera,
}: {
  habitaciones: Habitacion[];
  cocheras: Cochera[];
  onClickHabitacion: (h: Habitacion) => void;
  onClickCochera: (c: Cochera) => void;
  onClickProximaReserva: (h: Habitacion) => void;
  onClickFotos: (h: Habitacion) => void;
  onGuardarNotas: (h: Habitacion, notas: string) => void;
  onGuardarNotasHabitacion: (h: Habitacion, notas: string) => void;
  onCambiarEstadoCochera: (c: Cochera, ocupada: boolean) => void;
  onGuardarNotasCochera: (c: Cochera, notas: string) => void;
  onClickFotosCochera: (c: Cochera) => void;
}) {
  return (
    <div>
      <div style={tarjetasGridStyle}>
        {habitaciones.map((h) => {
          const clickable = !!h.reservaHoy || h.estado === 'disponible' || (h.estado === 'ocupada' && !!h.estadiaId);
          const color = h.reservaHoy ? 'reservada' : h.estado;
          const etiqueta = h.reservaHoy ? 'Reservada' : ESTADO_LABEL[h.estado];
          const notasHk = h.huesped ? null : h.tareaHkEnProceso?.notas ?? null;
          const tituloClick = h.reservaHoy ? 'Ver la reserva y pasarla a estadía' : h.estado === 'disponible' ? 'Hacer check-in' : 'Ver detalle';
          // Canal de la reserva que ocupa (o va a ocupar hoy) la habitación
          // -- ver colorOrigen.ts, mismo criterio que la leyenda del
          // calendario de Reservas. Sin huésped ni reserva de hoy no hay
          // ningún origen que mostrar.
          const origenInfo = h.huesped
            ? { origen: h.origen, creadoPorAgente: h.creadoPorAgente }
            : h.reservaHoy
              ? { origen: h.reservaHoy.origen, creadoPorAgente: h.reservaHoy.creadoPorAgente }
              : null;
          return (
            <div
              key={h.id}
              onClick={() => clickable && onClickHabitacion(h)}
              style={{
                ...tarjetaStyle,
                background: ESTADO_COLOR_INTENSO[color].bg,
                border: `2px solid ${ESTADO_COLOR_INTENSO[color].border}`,
                cursor: clickable ? 'pointer' : 'default',
              }}
              title={clickable ? tituloClick : undefined}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {h.vehiculoTipo && (
                    <span
                      title={`Vehículo: ${h.vehiculoTipo}`}
                      style={{ fontSize: 16, lineHeight: 1 }}
                    >
                      {h.vehiculoTipo === 'moto' ? '🏍️' : '🚗'}
                    </span>
                  )}
                  <span style={{ fontSize: 20, fontWeight: 700, color: 'var(--text-primary)' }}>{h.hab_numero}</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClickFotos(h);
                    }}
                    title={h.tieneFoto1 || h.tieneFoto2 ? 'Ver fotos de la habitación' : 'Subir foto de la habitación'}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      cursor: 'pointer',
                      fontSize: 14,
                      lineHeight: 1,
                      opacity: h.tieneFoto1 || h.tieneFoto2 ? 1 : 0.4,
                    }}
                  >
                    📷
                  </button>
                </span>
                <span style={{ fontSize: 10, fontWeight: 700, color: ESTADO_COLOR_INTENSO[color].text }}>{etiqueta}</span>
              </div>
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>{h.tipos_habitacion?.nombre ?? '—'}</span>
              {(h.huesped || h.reservaHoy?.huesped) && (
                <span
                  style={{
                    fontSize: 12,
                    color: 'var(--text-primary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={h.huesped ?? h.reservaHoy?.huesped ?? undefined}
                >
                  {h.huesped ?? h.reservaHoy?.huesped}
                </span>
              )}
              {h.huesped && h.checkinReal && (
                <span style={{ fontSize: 11, fontWeight: 700, color: '#000000' }}>
                  Chk in: {formatoFechaHora(h.checkinReal)}
                </span>
              )}
              {h.huesped && h.checkoutPrevisto && (
                <span style={{ fontSize: 11, fontWeight: 700, color: '#000000' }}>
                  Chk out: {formatoFechaHora(h.checkoutPrevisto)}
                </span>
              )}
              {h.huesped && (
                <span
                  style={{
                    fontSize: 13,
                    fontWeight: h.saldo != null && h.saldo > 0 ? 700 : 600,
                    color: h.saldo != null && h.saldo > 0 ? '#ffffff' : 'var(--text-primary)',
                  }}
                >
                  Saldo: {h.saldo != null ? `S/. ${h.saldo.toFixed(2)}` : '—'}
                </span>
              )}
              {h.cocheraNumero && (
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--nota-texto)' }}>
                  {h.vehiculoTipo === 'moto' ? '🏍️' : '🚗'} Cochera {h.cocheraNumero}
                </span>
              )}
              {h.proximaReservaHoy && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onClickProximaReserva(h);
                  }}
                  style={{
                    alignSelf: 'flex-start',
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    color: 'var(--nota-texto)',
                    fontSize: 11,
                    fontWeight: 700,
                    textDecoration: 'underline',
                    cursor: 'pointer',
                  }}
                  title={`Ver la reserva -- ${h.proximaReservaHoy.huesped ?? '—'}, sin check-in todavía`}
                >
                  🔜 Reserva {horaLima(h.proximaReservaHoy.checkinPrevisto)}
                </button>
              )}
              {h.huesped && (
                <div onClick={(e) => e.stopPropagation()}>
                  <NotasCelda notas={h.notas ?? ''} onGuardar={(n) => onGuardarNotas(h, n)} tarjeta />
                </div>
              )}
              {!h.huesped && notasHk && (
                <span
                  style={{
                    fontSize: 11,
                    color: 'var(--nota-texto)',
                    fontWeight: 700,
                    fontStyle: 'italic',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={notasHk}
                >
                  {notasHk}
                </span>
              )}
              {!h.huesped && !notasHk && (
                <div onClick={(e) => e.stopPropagation()}>
                  <NotasCelda
                    notas={h.notas_operativas ?? ''}
                    onGuardar={(n) => onGuardarNotasHabitacion(h, n)}
                    tarjeta
                  />
                </div>
              )}
              {origenInfo && (
                <span
                  style={{
                    alignSelf: 'flex-start',
                    background: colorPorOrigen(origenInfo),
                    color: '#fff',
                    fontSize: 10,
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: 999,
                  }}
                >
                  {labelPorOrigen(origenInfo)}
                </span>
              )}
              {!h.huesped && !h.reservaHoy && h.estado === 'disponible' && (
                <span style={{ fontSize: 11, fontWeight: 700, color: ESTADO_COLOR_INTENSO.disponible.text }}>
                  📅{' '}
                  {h.diasHastaProximaReserva == null
                    ? 'Disponible más de 30 días'
                    : `Disponible ${h.diasHastaProximaReserva} día${h.diasHastaProximaReserva === 1 ? '' : 's'}`}
                </span>
              )}
            </div>
          );
        })}
      </div>

      {habitaciones.length === 0 && (
        <p style={{ color: 'var(--text-muted)' }}>No hay habitaciones registradas.</p>
      )}

      {cocheras.length > 0 && (
        <div style={{ marginTop: 24 }}>
          <h2 style={{ fontSize: 16, marginBottom: 10 }}>Cocheras</h2>
          <div style={tarjetasGridStyle}>
            {cocheras.map((c) => {
              const clickable = c.estado === 'ocupada' && !!c.ocupante?.habNumero;
              return (
                <div
                  key={c.id}
                  onClick={() => clickable && onClickCochera(c)}
                  style={{
                    ...tarjetaStyle,
                    background: ESTADO_COLOR_INTENSO[c.estado].bg,
                    border: `2px solid ${ESTADO_COLOR_INTENSO[c.estado].border}`,
                    cursor: clickable ? 'pointer' : 'default',
                    minHeight: 76,
                  }}
                  title={clickable ? 'Ver detalle' : undefined}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'baseline',
                      flexWrap: 'wrap',
                      rowGap: 4,
                    }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <span
                        style={{
                          fontSize: c.numero.length > 3 ? 16 : 24,
                          fontWeight: 700,
                          color: '#fff',
                          textShadow: '0 1px 3px rgba(0,0,0,0.6)',
                        }}
                      >
                        {c.numero}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onClickFotosCochera(c);
                        }}
                        title={c.tieneFoto1 || c.tieneFoto2 ? 'Ver fotos de la cochera' : 'Subir foto de la cochera'}
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          cursor: 'pointer',
                          fontSize: 14,
                          lineHeight: 1,
                          opacity: c.tieneFoto1 || c.tieneFoto2 ? 1 : 0.5,
                        }}
                      >
                        📷
                      </button>
                    </span>
                    {c.ocupante ? (
                      <span style={{ fontSize: 10, fontWeight: 700, color: ESTADO_COLOR_INTENSO[c.estado].text }}>
                        {ESTADO_COCHERA_LABEL[c.estado]}
                      </span>
                    ) : (
                      <label
                        onClick={(e) => e.stopPropagation()}
                        style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}
                        title="Ocupar/liberar esta cochera a mano (sin ligarla a ninguna habitación, ej. auto de un cliente externo o del personal)"
                      >
                        <input
                          type="checkbox"
                          checked={c.estado === 'ocupada'}
                          onChange={(e) => onCambiarEstadoCochera(c, e.target.checked)}
                          style={checkboxCocheraTarjetaStyle}
                        />
                        <span style={{ fontSize: 10, fontWeight: 700, color: ESTADO_COLOR_INTENSO[c.estado].text }}>
                          {ESTADO_COCHERA_LABEL[c.estado]}
                        </span>
                      </label>
                    )}
                  </div>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {c.tamano}
                    {c.tipo_vehiculo_permitido ? ` · ${c.tipo_vehiculo_permitido}` : ''}
                    {c.es_externa ? ' · externa' : ''}
                  </span>
                  {c.ocupante && (
                    <span style={{ fontSize: 11, color: '#fff' }}>
                      Hab. <b style={{ fontSize: 15 }}>{c.ocupante.habNumero}</b> · {c.ocupante.huesped ?? '—'}
                    </span>
                  )}
                  <div onClick={(e) => e.stopPropagation()}>
                    <NotasCelda notas={c.notas ?? ''} onGuardar={(n) => onGuardarNotasCochera(c, n)} tarjeta />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// Solo lectura -- de un vistazo, quién llega mañana, pasado y el siguiente
// (3 días), para anticipar limpieza/HK y recepción sin tener que ir al
// calendario de Reservas. Mismo color "reservada" (celeste) que ya se usa
// en el resto de esta pantalla para una habitación con reserva pendiente.
function ProximasLlegadas({ llegadas }: { llegadas: ProximaLlegada[] }) {
  const dias = [1, 2, 3].map((offset) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });

  return (
    <div style={{ marginTop: 28 }}>
      <h2 style={{ fontSize: 16, marginBottom: 10 }}>Próximas llegadas</h2>
      {dias.map((fechaYMD) => {
        const delDia = llegadas.filter((l) => fechaLimaYMD(l.checkinPrevisto) === fechaYMD);
        return (
          <div key={fechaYMD} style={{ marginBottom: 16 }}>
            <p style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 8 }}>
              {tituloFechaLima(fechaYMD)}
            </p>
            {delDia.length === 0 ? (
              <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>Sin llegadas.</p>
            ) : (
              <div style={tarjetasGridStyle}>
                {delDia.map((l, i) => (
                  <div
                    key={i}
                    style={{
                      ...tarjetaStyle,
                      background: ESTADO_COLOR_INTENSO.reservada.bg,
                      border: `2px solid ${ESTADO_COLOR_INTENSO.reservada.border}`,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                      <span style={{ fontSize: 20, fontWeight: 700, color: 'var(--text-primary)' }}>{l.habNumero}</span>
                      <span style={{ fontSize: 12, fontWeight: 700, color: ESTADO_COLOR_INTENSO.reservada.text }}>
                        {horaLima(l.checkinPrevisto)}
                      </span>
                    </div>
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{l.tipoHabitacion ?? '—'}</span>
                    <span
                      style={{
                        fontSize: 12,
                        color: 'var(--text-primary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={l.huesped}
                    >
                      {l.huesped}
                    </span>
                    <span style={{ fontSize: 11, fontWeight: 700, color: ESTADO_COLOR_INTENSO.reservada.text }}>
                      {ORIGEN_LABEL[l.origen] ?? l.origen}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Habitaciones ocupadas (tengan tarea o no, para que recepción revise una
// por una) + limpieza/mantenimiento -- toda la cola de HK en un solo lugar,
// con checks manuales que hacen exactamente lo mismo que haría HK desde su
// propio módulo (mismos endpoints de tareas-hk). El filtro de fecha usa el
// mismo 'fecha' de TareasHkService.listar(), que ya arrastra al día actual
// las tareas 'planificado' que quedaron pendientes de días anteriores (ver
// rolloverPlanificadasVencidas() en el backend) -- así nunca se pierde una
// pendiente aunque no se haya cerrado el día que se creó.
function SeccionMantenimientoLimpieza({
  hotelId,
  habitaciones,
  onCambio,
}: {
  hotelId: string;
  habitaciones: Habitacion[];
  onCambio: () => void;
}) {
  const [tareas, setTareas] = useState<TareaHkFila[]>([]);
  const [fechaFiltro, setFechaFiltro] = useState(hoyLimaYMD());
  // Por defecto no se ven las ya terminadas (la habitación quedó limpia y
  // disponible, o se resolvió el mantenimiento -- ya no hay nada por
  // hacer). Este filtro las vuelve a mostrar, para revisar cuál fue el
  // plan completo del día.
  const [mostrarTerminadas, setMostrarTerminadas] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accionando, setAccionando] = useState<string | null>(null);

  function cargarTareas() {
    setLoading(true);
    return api
      .get<TareaHkFila[]>(`/hoteles/${hotelId}/tareas-hk?fecha=${fechaFiltro}`)
      .then(setTareas)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudieron cargar las tareas'))
      .finally(() => setLoading(false));
  }

  // También se vuelve a cargar cuando cambia `habitaciones` (nueva
  // referencia en cada `cargar()` del padre): así "Refrescar" y el
  // auto-refresh después de una acción (check-in, marcar disponible, etc.)
  // también actualizan esta sección -- si no, quedaba mostrando datos
  // viejos (ej. una habitación ya limpia seguía apareciendo como
  // pendiente) hasta que algo dentro de la sección misma la recargara.
  useEffect(() => {
    cargarTareas();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hotelId, fechaFiltro, habitaciones]);

  // Planifica un mantenimiento con huésped dentro (CLAUDE.md 3.2: se le
  // pregunta al huésped si autoriza el ingreso) -- la única forma de
  // "planificar" desde una fila 'ocupada_sin_tarea', ya que limpieza y
  // mantenimiento sin huésped siempre nacen con su propia tarea (al
  // checkout o cuando HK la crea).
  async function crearTareaConHuesped(habitacionId: string) {
    setAccionando(habitacionId);
    setError(null);
    try {
      await api.post(`/hoteles/${hotelId}/tareas-hk`, {
        habitacionId,
        tipo: 'mantenimiento',
        conHuespedDentro: true,
      });
      await cargarTareas();
      onCambio();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo planificar el mantenimiento');
    } finally {
      setAccionando(null);
    }
  }

  async function iniciarTarea(habitacionId: string, tareaId: string) {
    setAccionando(habitacionId);
    setError(null);
    try {
      await api.post(`/hoteles/${hotelId}/tareas-hk/${tareaId}/iniciar`);
      await cargarTareas();
      onCambio();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo iniciar la tarea');
    } finally {
      setAccionando(null);
    }
  }

  async function terminarTarea(habitacionId: string, tareaId: string) {
    setAccionando(habitacionId);
    setError(null);
    try {
      await api.post(`/hoteles/${hotelId}/tareas-hk/${tareaId}/terminar`);
      await cargarTareas();
      onCambio();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo terminar la tarea');
    } finally {
      setAccionando(null);
    }
  }

  async function marcarSinNecesidad(habitacionId: string) {
    setAccionando(habitacionId);
    setError(null);
    try {
      await api.post(`/hoteles/${hotelId}/tareas-hk/sin-mantenimiento`, { habitacionId });
      await cargarTareas();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo guardar');
    } finally {
      setAccionando(null);
    }
  }

  // Desmarca "no necesita mantenimiento" por si recepción se equivocó de
  // casillero -- borra el registro (ver TareasHkService.eliminar(), que
  // permite borrar este marcador puntual aunque quede 'terminado') y la
  // habitación vuelve a pedir la validación del día.
  async function deshacerSinNecesidad(habitacionId: string, tareaId: string) {
    setAccionando(habitacionId);
    setError(null);
    try {
      await api.delete(`/hoteles/${hotelId}/tareas-hk/${tareaId}`);
      await cargarTareas();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo desmarcar');
    } finally {
      setAccionando(null);
    }
  }

  async function marcarDisponible(habitacionId: string) {
    setAccionando(habitacionId);
    setError(null);
    try {
      await api.patch(`/hoteles/${hotelId}/habitaciones/${habitacionId}/marcar-disponible`);
      await cargarTareas();
      onCambio();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo marcar disponible');
    } finally {
      setAccionando(null);
    }
  }

  const esHoy = fechaFiltro === hoyLimaYMD();
  // Una habitación cuyo checkout ya está programado para el día que se está
  // viendo no necesita ninguna decisión de mantenimiento -- al hacer el
  // checkout se genera sola la tarea de limpieza (ver
  // EstadiasService.checkout()), que es la única tarea real que va a
  // existir para esa habitación ese día. Se usa tanto para no generar la
  // fila sintética de "hay que evaluar" como para ocultar una marca de
  // "no necesita mantenimiento" que ya se hubiera puesto antes de que se
  // programara/supiera esa salida (ver más abajo).
  const habitacionesConCheckoutHoy = new Set(
    habitaciones
      .filter((h) => h.checkoutPrevisto && fechaLimaYMD(h.checkoutPrevisto) === fechaFiltro)
      .map((h) => h.id),
  );
  const filasBrutas: FilaMantenimiento[] = [];
  const idsConTarea = new Set<string>();
  for (const t of tareas) {
    idsConTarea.add(t.habitacion_id);
    filasBrutas.push({
      habitacionId: t.habitacion_id,
      habNumero: t.habitaciones?.hab_numero ?? 0,
      tipoHabitacion: t.habitaciones?.tipos_habitacion?.nombre ?? null,
      tarea: t,
      categoria: categoriaDeTarea(t),
    });
  }
  // Solo se proyectan habitaciones ocupadas sin tarea para HOY -- para una
  // fecha pasada esto sería el estado ACTUAL de la habitación, no el que
  // tenía ese día, así que no tendría sentido. idsConTarea se arma ANTES
  // de filtrar las terminadas de más abajo, para que una habitación recién
  // resuelta hoy no reaparezca como "ocupada sin tarea".
  if (esHoy) {
    for (const h of habitaciones) {
      if (h.estado !== 'ocupada' || idsConTarea.has(h.id)) continue;
      if (habitacionesConCheckoutHoy.has(h.id)) continue;
      filasBrutas.push({
        habitacionId: h.id,
        habNumero: h.hab_numero,
        tipoHabitacion: h.tipos_habitacion?.nombre ?? null,
        tarea: null,
        categoria: 'ocupada_sin_tarea',
      });
    }
  }
  // Si además de "no necesita mantenimiento" ya existe otra tarea para la
  // misma habitación hoy (ej. la limpieza que se crea sola al hacer
  // checkout), esa marca quedó obsoleta -- ya no aporta nada nuevo y solo
  // hace ver la habitación "duplicada" con un registro que no es la tarea
  // real pendiente. Se oculta en la vista por defecto; con "Ver plan del
  // día" se sigue viendo, ahí sí es historial completo del día.
  const habitacionesConOtraTarea = new Set(
    filasBrutas.filter((f) => f.categoria !== 'sin_necesidad').map((f) => f.habitacionId),
  );
  // Para HOY, una tarea ya terminada no tiene nada más por hacer -- por
  // defecto se saca de la vista apenas se completa (ej. hab. 403: limpieza
  // terminada, ya está disponible, no debe seguir apareciendo acá) salvo
  // que se active "Ver plan del día", para revisar todo lo que se hizo.
  // 'sin_necesidad' es la excepción: la habitación sigue ocupada y hay que
  // poder verla marcada el resto del día (para no volver a preguntar dos
  // veces), así que no se oculta aunque cuente como 'terminado' -- al día
  // siguiente desaparece sola porque el filtro de fecha (?fecha=) ya no
  // trae ese registro (ver TareasHkService.marcarSinMantenimiento()), y
  // ANTES de eso se oculta igual si ya la superó otra tarea, o si su
  // checkout ya quedó programado para hoy (ambas arriba).
  // Para una fecha pasada siempre se ve todo: es un filtro histórico.
  const filas =
    esHoy && !mostrarTerminadas
      ? filasBrutas.filter((f) =>
          f.categoria === 'sin_necesidad'
            ? !habitacionesConOtraTarea.has(f.habitacionId) && !habitacionesConCheckoutHoy.has(f.habitacionId)
            : f.tarea?.estado !== 'terminado',
        )
      : filasBrutas;
  filas.sort((a, b) => a.habNumero - b.habNumero);

  function estadoActualDe(habitacionId: string): Estado | undefined {
    return habitaciones.find((h) => h.id === habitacionId)?.estado;
  }

  return (
    <div style={{ marginTop: 28 }}>
      <h2 style={{ fontSize: 16, marginBottom: 10 }}>Mantenimientos y Limpiezas</h2>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', marginBottom: 12 }}>
        <div>
          <label style={{ fontSize: 11, color: 'var(--text-secondary)', display: 'block', marginBottom: 3 }}>
            Fecha
          </label>
          <input
            type="date"
            value={fechaFiltro}
            onChange={(e) => setFechaFiltro(e.target.value)}
            style={{ padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 'var(--radius)', fontSize: 13 }}
          />
        </div>
        {!esHoy && (
          <button
            type="button"
            onClick={() => setFechaFiltro(hoyLimaYMD())}
            style={{
              padding: '8px 10px',
              background: 'transparent',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius)',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            Hoy
          </button>
        )}
        {esHoy && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, paddingBottom: 8 }}>
            <input
              type="checkbox"
              checked={mostrarTerminadas}
              onChange={(e) => setMostrarTerminadas(e.target.checked)}
              style={checkboxGrandeStyle}
            />
            Ver plan del día (incluye las ya limpias/resueltas)
          </label>
        )}
      </div>

      {error && <p style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 8 }}>{error}</p>}

      {loading ? (
        <p style={{ color: 'var(--text-muted)' }}>Cargando...</p>
      ) : filas.length === 0 ? (
        <p style={{ color: 'var(--text-muted)' }}>No hay nada que mostrar para esta fecha.</p>
      ) : (
        <div style={{ overflow: 'auto', border: '1px solid var(--border)', borderRadius: 12 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, minWidth: 640 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--text-secondary)', fontSize: 11 }}>
                <th style={{ ...thStyle, fontSize: 12 }}>Habitación</th>
                <th style={{ ...thStyle, textAlign: 'center', fontSize: 12 }}>Planificada</th>
                <th style={{ ...thStyle, textAlign: 'center', fontSize: 12 }}>En proceso</th>
                <th style={{ ...thStyle, textAlign: 'center', fontSize: 12 }}>Terminada</th>
                <th style={{ ...thStyle, textAlign: 'center', fontSize: 12 }}>No necesita mantenimiento</th>
                <th style={{ ...thStyle, textAlign: 'center', borderRight: 'none', fontSize: 12 }}>Marcar disponible</th>
              </tr>
            </thead>
            <tbody>
              {filas.map((fila) => {
                const estadoActual = estadoActualDe(fila.habitacionId);
                const puedeMarcarDisponible = esHoy && (estadoActual === 'limpieza' || estadoActual === 'mantenimiento');
                const bloqueada = accionando === fila.habitacionId;
                const color = colorDeFila(fila);
                return (
                  <tr
                    key={`${fila.habitacionId}-${fila.tarea?.id ?? 'sin-tarea'}`}
                    style={{
                      borderTop: '1px solid var(--border-strong)',
                      background: color.bg,
                    }}
                  >
                    <td
                      style={{
                        ...tdStyle,
                        fontWeight: 700,
                        fontSize: 13.5,
                        color: color.text,
                        borderRight: `1px solid ${color.border}`,
                      }}
                    >
                      {fila.habNumero}
                      {fila.tipoHabitacion ? ` · ${fila.tipoHabitacion}` : ''}
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'center', padding: '10px' }}>
                      {fila.categoria === 'sin_necesidad' ? (
                        '—'
                      ) : (
                        <input
                          type="checkbox"
                          checked={!!fila.tarea}
                          disabled={!!fila.tarea || bloqueada}
                          onChange={() => crearTareaConHuesped(fila.habitacionId)}
                          title={fila.tarea ? 'Ya planificada' : 'Planificar mantenimiento (con huésped dentro)'}
                          style={checkboxGrandeStyle}
                        />
                      )}
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'center', padding: '10px' }}>
                      {fila.categoria === 'sin_necesidad' ? (
                        '—'
                      ) : (
                        <input
                          type="checkbox"
                          checked={fila.tarea?.estado === 'en_proceso' || fila.tarea?.estado === 'terminado'}
                          disabled={fila.tarea?.estado !== 'planificado' || bloqueada}
                          onChange={() => fila.tarea && iniciarTarea(fila.habitacionId, fila.tarea.id)}
                          style={checkboxGrandeStyle}
                        />
                      )}
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'center', padding: '10px' }}>
                      {fila.categoria === 'sin_necesidad' ? (
                        '—'
                      ) : (
                        <input
                          type="checkbox"
                          checked={fila.tarea?.estado === 'terminado'}
                          disabled={fila.tarea?.estado !== 'en_proceso' || bloqueada}
                          onChange={() => fila.tarea && terminarTarea(fila.habitacionId, fila.tarea.id)}
                          style={checkboxGrandeStyle}
                        />
                      )}
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'center', padding: '10px' }}>
                      {fila.categoria === 'sin_necesidad' ? (
                        <input
                          type="checkbox"
                          checked
                          disabled={!esHoy || bloqueada}
                          onChange={() => fila.tarea && deshacerSinNecesidad(fila.habitacionId, fila.tarea.id)}
                          title={esHoy ? 'Marcado por recepción -- click para desmarcar si fue un error' : 'Marcado por recepción'}
                          style={checkboxGrandeStyle}
                        />
                      ) : fila.categoria === 'ocupada_sin_tarea' ? (
                        <input
                          type="checkbox"
                          checked={false}
                          disabled={bloqueada}
                          onChange={() => marcarSinNecesidad(fila.habitacionId)}
                          title="Confirmar que hoy no necesita mantenimiento"
                          style={checkboxGrandeStyle}
                        />
                      ) : (
                        '—'
                      )}
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'center', borderRight: 'none', padding: '10px' }}>
                      {puedeMarcarDisponible ? (
                        <input
                          type="checkbox"
                          checked={false}
                          disabled={bloqueada}
                          onChange={() => marcarDisponible(fila.habitacionId)}
                          title="Usar solo si HK ya terminó pero se le olvidó cerrar la tarea"
                          style={checkboxGrandeStyle}
                        />
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// Filtro simple sobre las habitaciones ya cargadas por el panel -- a
// diferencia de Mantenimientos y Limpiezas (que tiene su propio historial
// por fecha en tareas_hk), acá no hace falta pedir nada al backend: el
// desayuno de hoy es un dato de la estadía en curso, así que "Refrescar"
// (o el auto-refresh del padre) ya trae todo actualizado solo con recargar
// `habitaciones`.
type FiltroDesayuno = 'todas' | 'con' | 'sin';

function SeccionPlanificacionDesayunos({
  habitaciones,
  onGuardarNotas,
  onGuardarDesayuno,
  accionandoHabId,
}: {
  habitaciones: Habitacion[];
  onGuardarNotas: (hab: Habitacion, notas: string) => void;
  onGuardarDesayuno: (hab: Habitacion, incluyeDesayuno: boolean) => void;
  accionandoHabId: string | null;
}) {
  const [filtro, setFiltro] = useState<FiltroDesayuno>('todas');

  const ocupadas = habitaciones
    .filter((h) => h.estado === 'ocupada')
    .filter((h) => (filtro === 'con' ? h.incluyeDesayuno : filtro === 'sin' ? !h.incluyeDesayuno : true))
    .sort((a, b) => a.hab_numero - b.hab_numero);

  return (
    <div style={{ marginTop: 28 }}>
      <h2 style={{ fontSize: 16, marginBottom: 10 }}>Planificación de Desayunos</h2>
      <div style={{ marginBottom: 12 }}>
        <label style={{ fontSize: 11, color: 'var(--text-secondary)', display: 'block', marginBottom: 3 }}>
          Desayuno
        </label>
        <select
          value={filtro}
          onChange={(e) => setFiltro(e.target.value as FiltroDesayuno)}
          style={{ padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 'var(--radius)', fontSize: 13 }}
        >
          <option value="todas">Todas las ocupadas</option>
          <option value="con">Con desayuno</option>
          <option value="sin">Sin desayuno</option>
        </select>
      </div>

      {ocupadas.length === 0 ? (
        <p style={{ color: 'var(--text-muted)' }}>No hay habitaciones ocupadas que coincidan con el filtro.</p>
      ) : (
        <div style={{ overflow: 'auto', border: '1px solid var(--border-strong)', borderRadius: 8 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, minWidth: 560 }}>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                <th style={thDesayunoStyle}>Habitación</th>
                <th style={thDesayunoStyle}>Origen</th>
                <th style={{ ...thDesayunoStyle, textAlign: 'center' }}>¿Incluye desayuno?</th>
                <th style={{ ...thDesayunoStyle, borderRight: 'none' }}>Notas</th>
              </tr>
            </thead>
            <tbody>
              {ocupadas.map((h, i) => {
                const fondoFila = i % 2 === 0 ? 'var(--surface-1)' : 'var(--surface-0)';
                return (
                  <tr key={h.id} style={{ background: fondoFila }}>
                    <td style={{ ...tdDesayunoStyle, fontWeight: 600, color: 'var(--text-primary)' }}>
                      {h.hab_numero}
                      {h.tipos_habitacion ? ` · ${h.tipos_habitacion.nombre}` : ''}
                    </td>
                    <td style={tdDesayunoStyle}>{labelPorOrigen(h)}</td>
                    <td style={{ ...tdDesayunoStyle, textAlign: 'center', padding: '10px' }}>
                      <input
                        type="checkbox"
                        checked={h.incluyeDesayuno}
                        disabled={accionandoHabId === h.id}
                        onChange={(e) => onGuardarDesayuno(h, e.target.checked)}
                        title={accionandoHabId === h.id ? 'Procesando...' : 'Marcar/desmarcar si esta estadía incluye desayuno'}
                        style={{ ...checkboxGrandeStyle, cursor: accionandoHabId === h.id ? 'wait' : checkboxGrandeStyle.cursor }}
                      />
                    </td>
                    <td style={{ ...tdDesayunoStyle, borderRight: 'none' }}>
                      <NotasCelda notas={h.notas ?? ''} onGuardar={(n) => onGuardarNotas(h, n)} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// Grilla completa (líneas verticales y horizontales) + encabezado en
// negrita + cebra entre filas -- pedido explícitamente para esta tabla,
// a diferencia del resto del panel que usa thStyle/tdStyle (más discretos,
// sin cebra).
const thDesayunoStyle: CSSProperties = {
  padding: '9px 10px',
  whiteSpace: 'nowrap',
  position: 'sticky',
  top: 0,
  zIndex: 1,
  background: 'var(--surface-2)',
  color: 'var(--text-primary)',
  fontWeight: 700,
  fontSize: 12,
  borderRight: '1px solid var(--border-strong)',
  borderBottom: '2px solid var(--border-strong)',
};

const tdDesayunoStyle: CSSProperties = {
  padding: '9px 10px',
  color: 'var(--text-secondary)',
  whiteSpace: 'nowrap',
  borderRight: '1px solid var(--border-strong)',
  borderBottom: '1px solid var(--border-strong)',
};

const tarjetasGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))',
  gap: 12,
};

const tarjetaStyle: CSSProperties = {
  borderRadius: 12,
  padding: 12,
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  minHeight: 100,
};

function NotasCelda({
  notas,
  onGuardar,
  tarjeta,
}: {
  notas: string;
  onGuardar: (valor: string) => void;
  tarjeta?: boolean;
}) {
  const [editando, setEditando] = useState(false);
  const [valor, setValor] = useState(notas);

  useEffect(() => setValor(notas), [notas]);

  if (!editando) {
    // El botón ocupa todo el ancho de la celda -- si no, en una tabla sin
    // anchos de columna fijos el navegador le puede dar a la columna más
    // espacio del que ocupa el texto (ver Planificación de Desayunos, donde
    // la columna Notas queda bastante más ancha que "3 PAX"), y esa zona
    // vacía no respondía al clic, dando la impresión de que no se podía
    // editar. El truncado con "..." queda en el <span> de adentro, que sí
    // mantiene el ancho máximo angosto en la vista de tabla.
    return (
      <button
        onClick={() => setEditando(true)}
        style={{
          background: 'none',
          border: 'none',
          padding: 0,
          textAlign: 'left',
          cursor: 'pointer',
          width: '100%',
          display: 'block',
        }}
        title={notas || 'Agregar nota'}
      >
        <span
          style={{
            display: 'block',
            fontSize: tarjeta ? 11 : 12.5,
            fontWeight: notas ? 700 : undefined,
            color: notas ? 'var(--nota-texto)' : 'var(--text-muted)',
            maxWidth: tarjeta ? undefined : 180,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {notas || '+ nota'}
        </span>
      </button>
    );
  }

  return (
    <input
      autoFocus
      value={valor}
      onChange={(e) => setValor(e.target.value)}
      onBlur={() => {
        setEditando(false);
        if (valor !== notas) onGuardar(valor);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          setValor(notas);
          setEditando(false);
        }
      }}
      style={{
        width: '100%',
        minWidth: tarjeta ? undefined : 160,
        boxSizing: 'border-box',
        padding: '3px 6px',
        border: '1px solid var(--border-strong)',
        borderRadius: 4,
        fontSize: 12.5,
      }}
    />
  );
}

// Los checkboxes por defecto del navegador se ven muy finos/apagados en esta
// tabla -- se agrandan (con el check también más grande, vía transform) y se
// les pone un amarillo intenso al marcarse (en vez del color de marca, que
// se pierde contra el fondo rojo/naranja de estas filas) para que se note de
// un vistazo cuál casillero ya está marcado.
const checkboxGrandeStyle: CSSProperties = {
  width: 22,
  height: 22,
  accentColor: '#eab308',
  transform: 'scale(1.15)',
  cursor: 'pointer',
};

// La tarjeta de cochera es angosta (minHeight: 76) -- el checkboxGrandeStyle
// de arriba, pensado para una tabla espaciosa, se salía del recuadro y
// atropellaba la etiqueta "Disponible"/"Ocupada" de al lado.
const checkboxCocheraTarjetaStyle: CSSProperties = {
  width: 14,
  height: 14,
  accentColor: '#eab308',
  cursor: 'pointer',
};

const thStyle: CSSProperties = {
  padding: '8px 10px',
  whiteSpace: 'nowrap',
  position: 'sticky',
  top: 0,
  zIndex: 1,
  background: 'var(--surface-1)',
  borderRight: '1px solid var(--border)',
  boxShadow: '0 1px 0 var(--border-strong)',
};
const tdStyle: CSSProperties = {
  padding: '8px 10px',
  color: 'var(--text-secondary)',
  whiteSpace: 'nowrap',
  borderRight: '1px solid var(--border)',
};

const linkBtnStyle: CSSProperties = {
  background: 'none',
  border: 'none',
  padding: 0,
  color: 'var(--brand)',
  fontSize: 12.5,
  fontWeight: 500,
  cursor: 'pointer',
  textDecoration: 'underline',
};
