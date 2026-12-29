import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import { CheckinDto } from './dto/checkin.dto';
import { CheckinRapidoDto } from './dto/checkin-rapido.dto';
import { CheckoutDto } from './dto/checkout.dto';
import {
  RegistrarMovimientoDto,
  TipoMovimientoCuenta,
  MetodoPago,
} from './dto/registrar-movimiento.dto';
import { ListarEstadiasQueryDto } from './dto/listar-estadias-query.dto';
import { ActualizarNotasDto } from './dto/actualizar-notas.dto';
import { ActualizarEstadiaDto } from './dto/actualizar-estadia.dto';
import { EditarMovimientoDto } from './dto/editar-movimiento.dto';
import { TrasladarHabitacionDto } from './dto/trasladar-habitacion.dto';
import { ReservasService } from '../reservas/reservas.service';
import { CrearReservaDto, OrigenReserva } from '../reservas/dto/crear-reserva.dto';
import { TipoCambioService } from '../tipo-cambio/tipo-cambio.service';
import { SupabaseService } from '../common/supabase/supabase.service';

interface HotelHoras {
  hora_checkin: string;
  hora_checkout: string;
  modo_24h: boolean;
}

// Perú (America/Lima) es UTC-5 todo el año, sin horario de verano. Las horas
// de check-in/checkout que configura el hotel son hora de Lima, pero el
// servidor (Render en producción) no necesariamente corre con esa zona
// horaria -- Date.setHours()/getHours() usan la hora LOCAL DEL PROCESO, así
// que para comparar contra hora_checkin/hora_checkout hay que traducir el
// instante real a "reloj de pared de Lima" explícitamente en vez de confiar
// en el TZ del servidor.
const PERU_UTC_OFFSET_MS = 5 * 60 * 60 * 1000;

// Tope defensivo para EstadiasService.listar() al buscar por nombre/doc
// dentro de 'finalizada' -- un término de búsqueda real ya acota el
// resultado solo, esto es para no repetir el otro anti-patrón ya evitado en
// este archivo (una lista de ids gigante por una búsqueda demasiado corta).
const LIMITE_BUSQUEDA_FINALIZADAS = 500;

function comoRelojLima(fecha: Date): Date {
  return new Date(fecha.getTime() - PERU_UTC_OFFSET_MS);
}

function desdeRelojLima(relojLima: Date): Date {
  return new Date(relojLima.getTime() + PERU_UTC_OFFSET_MS);
}

function fechaHoraLimaTexto(fecha: Date): string {
  const lima = comoRelojLima(fecha);
  const dd = String(lima.getUTCDate()).padStart(2, '0');
  const mm = String(lima.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = lima.getUTCFullYear();
  const hh = String(lima.getUTCHours()).padStart(2, '0');
  const min = String(lima.getUTCMinutes()).padStart(2, '0');
  return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
}

interface EstadiaConReserva {
  id: string;
  estado_actual: 'pendiente' | 'en_curso' | 'finalizada';
  saldo: number;
  checkin_real: string | null;
  checkout_real: string | null;
  facturable: boolean;
  reserva_habitacion: {
    id: string;
    habitacion_id: string;
    subtotal: number;
    tarifa_dia: number;
    dias: number;
    nro_personas: number;
    incluye_desayuno: boolean;
    cochera_id: string | null;
    observaciones: string | null;
    fecha_hora_checkout_prevista: string;
    habitaciones: { hab_numero: number; piso: number; tipo_id: string } | null;
    reservas: {
      id: string;
      hotel_id: string;
      estado: string;
      huesped_id: string;
      origen: OrigenReserva;
      creado_por_agente: boolean;
      huespedes: {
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
      } | null;
    };
    vehiculos: { id: string; marca: string | null; tipo: string | null; placa: string | null } | null;
  };
}

@Injectable()
export class EstadiasService {
  constructor(
    private readonly reservasService: ReservasService,
    private readonly tipoCambioService: TipoCambioService,
    private readonly supabase: SupabaseService,
  ) {}

  /**
   * Check-in: crea la estadía la primera vez que se hace check-in de esa
   * línea de reserva (no se crea al momento de reservar, ver CLAUDE.md 3.1
   * — reservas es la planificación, estadias es la ocupación real).
   */
  async checkin(
    client: SupabaseClient,
    hotelId: string,
    dto: CheckinDto,
    personalId: string,
    opciones: { validarFechaHoy?: boolean } = {},
  ) {
    const { data: rh, error: rhError } = await client
      .from('reserva_habitacion')
      .select(
        `
        id, habitacion_id, subtotal, tarifa_dia, dias, cargo_aforo_extra,
        cobro_early, cobro_late, cobro_mascota, fecha_hora_checkin_prevista,
        habitaciones(estado),
        reservas!inner(id, hotel_id, estado, moneda, facturable)
      `,
      )
      .eq('id', dto.reservaHabitacionId)
      .maybeSingle();

    if (rhError) throw rhError;
    const reserva = (rh as any)?.reservas;
    if (!rh || reserva.hotel_id !== hotelId) {
      throw new NotFoundException(
        'La línea de reserva no existe en este hotel',
      );
    }
    if (reserva.estado === 'cancelada') {
      throw new BadRequestException(
        'No se puede hacer check-in de una reserva cancelada',
      );
    }

    const { data: existente, error: existenteError } = await client
      .from('estadias')
      .select('id, estado_actual')
      .eq('reserva_habitacion_id', dto.reservaHabitacionId)
      .maybeSingle();

    if (existenteError) throw existenteError;
    if (existente && existente.estado_actual !== 'pendiente') {
      throw new ConflictException(
        `Esta habitación ya tiene un check-in registrado (estado: ${existente.estado_actual})`,
      );
    }

    // La habitación tiene que estar libre en este instante -- la reserva
    // solo garantizó disponibilidad para el rango de fechas al crearla,
    // pero el estado real puede haber cambiado después (mantenimiento,
    // limpieza pendiente, etc).
    const habitacionEstado = (rh as any).habitaciones?.estado;
    if (habitacionEstado !== 'disponible') {
      throw new BadRequestException(
        `No se puede hacer check-in: la habitación está en estado '${habitacionEstado}', debe estar disponible.`,
      );
    }

    // Convertir una reserva en estadía (walk-in del día programado) solo se
    // permite el día exacto que corresponde -- no antes ni después. El
    // check-in rápido (walkin sin reserva previa) omite esta validación
    // porque su checkinPrevisto puede ajustarse a mano a la hora real de
    // llegada, no representa "el día de una reserva ya planificada".
    if (opciones.validarFechaHoy ?? true) {
      const hoyLima = comoRelojLima(new Date());
      const checkinPrevistoLima = comoRelojLima(new Date((rh as any).fecha_hora_checkin_prevista));
      const mismoDia =
        hoyLima.getUTCFullYear() === checkinPrevistoLima.getUTCFullYear() &&
        hoyLima.getUTCMonth() === checkinPrevistoLima.getUTCMonth() &&
        hoyLima.getUTCDate() === checkinPrevistoLima.getUTCDate();
      if (!mismoDia) {
        const fechaTexto = `${String(checkinPrevistoLima.getUTCDate()).padStart(2, '0')}/${String(checkinPrevistoLima.getUTCMonth() + 1).padStart(2, '0')}/${checkinPrevistoLima.getUTCFullYear()}`;
        throw new BadRequestException(
          `Esta reserva es para el ${fechaTexto}; el check-in solo se puede hacer ese día.`,
        );
      }
    }

    const ahora = new Date().toISOString();
    let estadiaId: string;

    // facturable se copia de la reserva al check-in (queda editable aparte
    // desde "Editar estadía" de ahí en adelante -- ver actualizar()).
    const facturable = reserva.facturable ?? false;

    if (existente) {
      const { data: actualizada, error: updError } = await client
        .from('estadias')
        .update({ checkin_real: ahora, estado_actual: 'en_curso', facturable })
        .eq('id', existente.id)
        .select('id')
        .single();
      if (updError) throw updError;
      estadiaId = actualizada.id;
    } else {
      const { data: creada, error: insError } = await client
        .from('estadias')
        .insert({
          reserva_habitacion_id: dto.reservaHabitacionId,
          checkin_real: ahora,
          estado_actual: 'en_curso',
          saldo: 0,
          facturable,
        })
        .select('id')
        .single();
      if (insError) throw insError;
      estadiaId = creada.id;
    }

    // Si la reserva se cotizó en dólares, la tarifa (y el cargo por aforo
    // extra, si lo hubiera) se convierten a soles al tipo de cambio vigente
    // en este instante -- el del día del check-in, no el del día en que se
    // hizo la reserva -- y esa conversión se guarda en la propia línea
    // (reserva_habitacion.tarifa_dia) para que de acá en adelante todo el
    // libro de la estadía quede en soles sin ambigüedad: extensiones de
    // días, "Editar estadía", el cierre automático de salidas vencidas
    // (ver extenderSalidasVencidas más abajo), todos leen tarifa_dia
    // directo sin volver a mirar reservas.moneda.
    const rhData = rh as any;
    const diasLinea = Number(rhData.dias);
    let tarifaDiaConvertida = Number(rhData.tarifa_dia);
    let aforoExtraConvertido = Number(rhData.cargo_aforo_extra ?? 0);
    let montoOriginalUsd: number | undefined;
    let tipoCambioAplicado: number | undefined;

    if (reserva.moneda === 'USD') {
      const tc = await this.tipoCambioService.obtenerVigente(client);
      if (!tc) {
        throw new BadRequestException(
          'Esta reserva está cotizada en dólares pero no hay un tipo de cambio configurado; el administrador debe ingresarlo en Configuración → Tipo de cambio antes de hacer el check-in.',
        );
      }
      tipoCambioAplicado = Number(tc.valor_compra);
      montoOriginalUsd = tarifaDiaConvertida * diasLinea + aforoExtraConvertido;
      // La tarifa diaria en USD se convierte a soles con el TC vigente y se
      // redondea SIEMPRE HACIA ARRIBA al medio sol (0.50) más cercano --
      // nunca hacia abajo, nunca al entero más próximo: 45.49 -> 45.50,
      // 45.51 -> 46.00, 45.50 -> 45.50 (ya es múltiplo, no cambia). El
      // importe total a cobrar sale de multiplicar esta tarifa diaria YA
      // redondeada por la cantidad de días -- no se redondea el total y
      // se divide después. Montos ya en soles (mascota, ajustes, etc.) no
      // pasan por esta regla, conservan sus decimales normales.
      const tarifaDiaSolesSinRedondear = Math.round(tarifaDiaConvertida * tipoCambioAplicado * 100) / 100;
      tarifaDiaConvertida = Math.ceil(tarifaDiaSolesSinRedondear * 2) / 2;
      aforoExtraConvertido = Math.round(aforoExtraConvertido * tipoCambioAplicado);

      const { error: convError } = await client
        .from('reserva_habitacion')
        .update({ tarifa_dia: tarifaDiaConvertida, cargo_aforo_extra: aforoExtraConvertido })
        .eq('id', dto.reservaHabitacionId);
      if (convError) throw convError;
    }

    // Cargo inicial de alquiler (tarifa*días + aforo extra, sin early/late
    // para que cada tipo de cargo se vea aparte en el libro de movimientos).
    const cargoAlquiler = tarifaDiaConvertida * diasLinea + aforoExtraConvertido;
    await this.insertarMovimiento(client, estadiaId, {
      tipo: 'alquiler',
      monto: cargoAlquiler,
      notas: 'Cargo inicial de alquiler al check-in',
      registradoPor: personalId,
      monedaPago: montoOriginalUsd !== undefined ? 'USD' : undefined,
      montoOriginal: montoOriginalUsd,
      tipoCambioAplicado,
    });

    const cobroEarly = Number(rhData.cobro_early ?? 0);
    if (cobroEarly > 0) {
      await this.insertarMovimiento(client, estadiaId, {
        tipo: 'early',
        monto: cobroEarly,
        notas: 'Ingreso antes de la hora de check-in',
        registradoPor: personalId,
      });
    }

    const cobroMascota = Number(rhData.cobro_mascota ?? 0);
    if (cobroMascota > 0) {
      await this.insertarMovimiento(client, estadiaId, {
        tipo: 'mascota',
        monto: cobroMascota,
        notas: 'Cargo por mascota',
        registradoPor: personalId,
      });
    }

    // Si la reserva traía uno o más anticipos (pagos adelantados, ver
    // ReservasService.procesarAnticipo()) todavía sin enlazar, se enlazan
    // recién ahora, cada uno como su propio 'pago' que reduce el saldo de
    // la estadía real. No genera un segundo ingreso de caja: si el
    // anticipo fue en efectivo, ya se contó en la caja de quien lo tomó en
    // su momento; si fue yape/tarjeta/transferencia, nunca tocó ninguna
    // caja (va directo a la cuenta de la empresa), igual que cualquier
    // otro pago con esos métodos.
    const reservaData = rhData.reservas;
    const { data: anticipos, error: anticiposError } = await client
      .from('anticipos_reserva')
      .select('id, monto, metodo_pago, fecha')
      .eq('reserva_id', reservaData.id)
      .is('vinculado_estadia_id', null);
    if (anticiposError) throw anticiposError;

    for (const anticipo of anticipos ?? []) {
      // La fecha del anticipo se deja explícita en la nota a propósito: es
      // un pago de OTRO día (y posiblemente de otro turno/recepcionista),
      // no de hoy -- por eso tampoco genera un ingreso de caja aquí (ver
      // comentario arriba); dejar la fecha visible evita que alguien lo
      // confunda con un pago del día del check-in al revisar el libro.
      const fechaAnticipoLima = comoRelojLima(new Date(anticipo.fecha));
      const fechaTexto = `${String(fechaAnticipoLima.getUTCDate()).padStart(2, '0')}/${String(fechaAnticipoLima.getUTCMonth() + 1).padStart(2, '0')}/${fechaAnticipoLima.getUTCFullYear()}`;
      await this.insertarMovimiento(client, estadiaId, {
        tipo: 'pago',
        monto: -Number(anticipo.monto),
        metodoPago: anticipo.metodo_pago,
        notas: `Anticipo de la reserva del ${fechaTexto} (${anticipo.metodo_pago})`,
        registradoPor: personalId,
      });
    }

    if ((anticipos ?? []).length > 0) {
      const { error: anticipoError } = await client
        .from('anticipos_reserva')
        .update({ vinculado_estadia_id: estadiaId })
        .eq('reserva_id', reservaData.id)
        .is('vinculado_estadia_id', null);
      if (anticipoError) throw anticipoError;
    }

    const { error: habError } = await client
      .from('habitaciones')
      .update({ estado: 'ocupada' })
      .eq('id', (rh as any).habitacion_id);
    if (habError) throw habError;

    // Una sola vez acá, después de postear alquiler + (early/mascota si
    // aplican) + anticipos -- ver comentario en insertarMovimiento().
    await this.recalcularSaldo(client, estadiaId);

    return this.obtenerDetalle(client, hotelId, estadiaId);
  }

  /**
   * Checkout: cierra la estadía y dispara la limpieza profunda (CLAUDE.md
   * 3.2 — la habitación pasa a 'limpieza' y se encola una tarea de HK).
   * No bloquea por saldo pendiente: el hotel permite cobrar después
   * (ver hoja CuentasCobrar en la migración).
   */
  async checkout(
    client: SupabaseClient,
    hotelId: string,
    estadiaId: string,
    personalId: string,
    dto?: CheckoutDto,
  ) {
    const estadia = await this.cargarEstadiaHotel(client, hotelId, estadiaId);
    if (estadia.estado_actual !== 'en_curso') {
      throw new BadRequestException(
        `No se puede hacer checkout: la estadía está en estado '${estadia.estado_actual}'`,
      );
    }

    const ahora = dto?.checkoutReal ? new Date(dto.checkoutReal) : new Date();
    const habitacionId = estadia.reserva_habitacion.habitacion_id;

    // Las 3-4 escrituras de acá abajo no dependen una de otra (tablas
    // distintas, ningún resultado de una alimenta a la siguiente) -- antes
    // se esperaban una por una; en paralelo, el tiempo total es el de la
    // más lenta, no la suma de las cuatro.
    const [updEstadia, updHab, insTarea, updCochera] = await Promise.all([
      client
        .from('estadias')
        .update({ checkout_real: ahora.toISOString(), estado_actual: 'finalizada' })
        .eq('id', estadiaId),
      client.from('habitaciones').update({ estado: 'limpieza' }).eq('id', habitacionId),
      client.from('tareas_hk').insert({
        hotel_id: hotelId,
        habitacion_id: habitacionId,
        tipo: 'limpieza',
        estado: 'planificado',
        con_huesped_dentro: false,
        definido_por: personalId,
      }),
      // La cochera es parte de la estadía igual que la habitación: si el
      // huésped tenía una asignada, se libera al hacer checkout.
      estadia.reserva_habitacion.cochera_id
        ? client
            .from('cocheras')
            .update({ estado: 'disponible' })
            .eq('id', estadia.reserva_habitacion.cochera_id)
        : Promise.resolve({ error: null }),
    ]);
    if (updEstadia.error) throw updEstadia.error;
    if (updHab.error) throw updHab.error;
    if (insTarea.error) throw insTarea.error;
    if (updCochera.error) throw updCochera.error;

    // El cargo por late ya NO se calcula ni se cobra solo al hacer
    // checkout -- lo decide recepción a mano (tipo 'late' en "Registrar
    // movimiento") al momento de cobrarle al huésped, caso por caso.

    return this.obtenerDetalle(client, hotelId, estadiaId);
  }

  /**
   * Revierte un checkout hecho por error (caso real: recepción le dio
   * checkout a la habitación equivocada mientras el huésped seguía
   * hospedado). Solo seguro si nada más pasó desde entonces -- por eso
   * exige que la habitación siga exactamente en 'limpieza' (el estado que
   * dejó el propio checkout()) y que la tarea de limpieza que generó siga
   * 'planificado' (nadie de HK la empezó). Si cualquiera de las dos ya
   * cambió, no se adivina qué pasó: se corta y se pide corregirlo a mano,
   * en vez de arriesgarse a pisar algo (ej. HK ya limpiando, o la
   * habitación ya reasignada a otro huésped).
   */
  async deshacerCheckout(client: SupabaseClient, hotelId: string, estadiaId: string) {
    const estadia = await this.cargarEstadiaHotel(client, hotelId, estadiaId);
    if (estadia.estado_actual !== 'finalizada') {
      throw new BadRequestException(
        `No se puede deshacer el checkout: la estadía está en estado '${estadia.estado_actual}', no 'finalizada'`,
      );
    }

    const habitacionId = estadia.reserva_habitacion.habitacion_id;

    const { data: hab, error: habLeerError } = await client
      .from('habitaciones')
      .select('estado')
      .eq('id', habitacionId)
      .maybeSingle();
    if (habLeerError) throw habLeerError;
    if (hab?.estado !== 'limpieza') {
      throw new ConflictException(
        'No se puede deshacer: la habitación ya no está en "Limpieza" (algo pasó después del checkout). Corrígelo a mano desde Habitaciones.',
      );
    }

    const { data: tarea, error: tareaError } = await client
      .from('tareas_hk')
      .select('id')
      .eq('habitacion_id', habitacionId)
      .eq('tipo', 'limpieza')
      .eq('estado', 'planificado')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (tareaError) throw tareaError;
    if (!tarea) {
      throw new ConflictException(
        'No se puede deshacer: no se encontró la tarea de limpieza pendiente que generó el checkout (puede que HK ya la haya iniciado). Corrígelo a mano desde Habitaciones.',
      );
    }

    const { error: updEstadiaError } = await client
      .from('estadias')
      .update({ checkout_real: null, estado_actual: 'en_curso' })
      .eq('id', estadiaId);
    if (updEstadiaError) throw updEstadiaError;

    const { error: updHabError } = await client
      .from('habitaciones')
      .update({ estado: 'ocupada' })
      .eq('id', habitacionId);
    if (updHabError) throw updHabError;

    const { error: delTareaError } = await client.from('tareas_hk').delete().eq('id', tarea.id);
    if (delTareaError) throw delTareaError;

    if (estadia.reserva_habitacion.cochera_id) {
      const { error: cocheraError } = await client
        .from('cocheras')
        .update({ estado: 'ocupada' })
        .eq('id', estadia.reserva_habitacion.cochera_id);
      if (cocheraError) throw cocheraError;
    }

    return this.obtenerDetalle(client, hotelId, estadiaId);
  }

  /**
   * Traslado de habitación: el huésped ya hizo check-in pero pide cambiarse
   * a otra habitación disponible. Todo lo que ya cuelga de
   * reserva_habitacion_id/estadia_id (movimientos_cuenta, anticipos,
   * vehículo, cochera) sigue apuntando a la misma línea sin tocarse -- solo
   * se reasigna reserva_habitacion.habitacion_id, igual que ya hace
   * actualizar() con la cochera. La habitación que se deja pasa a
   * 'disponible' directo si quedó limpia, o a 'limpieza' + tarea HK (mismo
   * flujo que checkout()) si no.
   */
  async trasladarHabitacion(
    client: SupabaseClient,
    hotelId: string,
    estadiaId: string,
    dto: TrasladarHabitacionDto,
    personalId: string,
  ) {
    const estadia = await this.cargarEstadiaHotel(client, hotelId, estadiaId);
    if (estadia.estado_actual !== 'en_curso') {
      throw new BadRequestException(
        `No se puede trasladar: la estadía está en estado '${estadia.estado_actual}'`,
      );
    }

    const habitacionActualId = estadia.reserva_habitacion.habitacion_id;
    if (dto.nuevaHabitacionId === habitacionActualId) {
      throw new BadRequestException('La habitación destino es la misma que la actual');
    }

    const { data: habNueva, error: habError } = await client
      .from('habitaciones')
      .select('id, estado, hab_numero, tipos_habitacion(aforo_max)')
      .eq('id', dto.nuevaHabitacionId)
      .eq('hotel_id', hotelId)
      .maybeSingle();
    if (habError) throw habError;
    if (!habNueva) {
      throw new NotFoundException('La habitación destino no existe en este hotel');
    }
    if (habNueva.estado !== 'disponible') {
      throw new BadRequestException(
        `No se puede trasladar: la habitación ${habNueva.hab_numero} está en estado '${habNueva.estado}'`,
      );
    }

    const aforoMax = Number((habNueva as any).tipos_habitacion?.aforo_max ?? 0);
    if (aforoMax > 0 && estadia.reserva_habitacion.nro_personas > aforoMax) {
      throw new BadRequestException(
        `La habitación ${habNueva.hab_numero} admite hasta ${aforoMax} persona(s); esta estadía tiene ${estadia.reserva_habitacion.nro_personas}.`,
      );
    }

    const { error: rhError } = await client
      .from('reserva_habitacion')
      .update({ habitacion_id: dto.nuevaHabitacionId })
      .eq('id', estadia.reserva_habitacion.id);
    if (rhError) throw rhError;

    // Si la habitación que se deja tiene una tarea de mantenimiento todavía
    // sin terminar (planificado o en_proceso), NO se puede simplemente
    // dejarla 'disponible' ni crearle una segunda tarea de limpieza aparte
    // -- esa tarea vieja sigue "con huésped dentro" y, si HK la termina
    // después del traslado, terminar() la dejaría 'ocupada' de nuevo sin
    // huésped real (bug real detectado en producción, habitación 202). En
    // vez de eso, la tarea existente se reconvierte a limpieza (como si
    // el traslado fuera un check-out) y HK la sigue viendo en su cola, sin
    // duplicados.
    const { data: tareaMantenimientoPendiente, error: tareaPendError } = await client
      .from('tareas_hk')
      .select('id')
      .eq('habitacion_id', habitacionActualId)
      .eq('tipo', 'mantenimiento')
      .in('estado', ['planificado', 'en_proceso'])
      .limit(1)
      .maybeSingle();
    if (tareaPendError) throw tareaPendError;

    if (tareaMantenimientoPendiente) {
      const { error } = await client
        .from('habitaciones')
        .update({ estado: 'limpieza' })
        .eq('id', habitacionActualId);
      if (error) throw error;

      const { error: convError } = await client
        .from('tareas_hk')
        .update({ tipo: 'limpieza', con_huesped_dentro: false })
        .eq('id', tareaMantenimientoPendiente.id);
      if (convError) throw convError;
    } else if (dto.habitacionQuedaLimpia) {
      const { error } = await client
        .from('habitaciones')
        .update({ estado: 'disponible' })
        .eq('id', habitacionActualId);
      if (error) throw error;
    } else {
      const { error } = await client
        .from('habitaciones')
        .update({ estado: 'limpieza' })
        .eq('id', habitacionActualId);
      if (error) throw error;

      const { error: tareaError } = await client.from('tareas_hk').insert({
        hotel_id: hotelId,
        habitacion_id: habitacionActualId,
        tipo: 'limpieza',
        estado: 'planificado',
        con_huesped_dentro: false,
        definido_por: personalId,
      });
      if (tareaError) throw tareaError;
    }

    const { error: ocuparError } = await client
      .from('habitaciones')
      .update({ estado: 'ocupada' })
      .eq('id', dto.nuevaHabitacionId);
    if (ocuparError) throw ocuparError;

    const numeroAnterior = estadia.reserva_habitacion.habitaciones?.hab_numero ?? '—';
    const notaTraslado = `Traslado de habitación: ${numeroAnterior} → ${habNueva.hab_numero}${dto.motivo ? ` (${dto.motivo})` : ''}`;
    await this.insertarMovimiento(client, estadiaId, {
      tipo: 'ajuste',
      monto: 0,
      notas: notaTraslado,
      registradoPor: personalId,
    });
    await this.recalcularSaldo(client, estadiaId);

    return this.obtenerDetalle(client, hotelId, estadiaId);
  }

  /**
   * Check-in directo desde el panel de Habitaciones (link por habitación):
   * resuelve al huésped por documento, arma una reserva 'walkin' de 1
   * línea con el checkout previsto calculado según la configuración de
   * horas del hotel, y hace check-in inmediato. Reutiliza
   * ReservasService.crear() (misma validación de disponibilidad y cálculo
   * de subtotal que el resto del sistema) y this.checkin().
   */
  async checkinRapido(
    client: SupabaseClient,
    hotelId: string,
    dto: CheckinRapidoDto,
    personalId: string,
  ) {
    const { data: hab, error: habError } = await client
      .from('habitaciones')
      .select('id, estado')
      .eq('id', dto.habitacionId)
      .eq('hotel_id', hotelId)
      .maybeSingle();
    if (habError) throw habError;
    if (!hab) throw new NotFoundException('La habitación no existe en este hotel');
    if (hab.estado !== 'disponible') {
      throw new BadRequestException(
        `No se puede hacer check-in: la habitación está en estado '${hab.estado}'`,
      );
    }

    const huespedId = await this.resolverHuesped(client, hotelId, dto);
    const hotel = await this.obtenerConfigHotel(client, hotelId);
    const checkinDate = new Date(dto.checkinPrevisto);
    // Si recepción eligió la fecha/hora de salida directamente, esa manda
    // -- se omite diasManual para que ReservasService.crear() derive los
    // días reales de la diferencia de fechas (ceil, mínimo 1 día: una
    // salida programada el mismo día del check-in siempre cuenta como 1).
    // Si no, se mantiene el cálculo de siempre (dias + hora de check-out
    // del hotel) y se fija diasManual con el valor exacto que pidió
    // recepción (ver el comentario de diasManual en
    // CrearReservaHabitacionDto sobre por qué hace falta fijarlo ahí).
    const checkoutElegido = dto.checkoutPrevisto ? new Date(dto.checkoutPrevisto) : null;
    if (checkoutElegido && checkoutElegido <= checkinDate) {
      throw new BadRequestException('La fecha/hora de salida programada debe ser posterior al check-in.');
    }
    const checkoutPrevisto = checkoutElegido ?? this.calcularCheckoutPrevisto(checkinDate, dto.dias, hotel);
    const cobroEarly = this.calcularCobroEarly(
      checkinDate,
      dto.tarifaDia,
      hotel,
      dto.cobroEarlyManual,
    );

    const reservaDto: CrearReservaDto = {
      huespedId,
      origen: dto.origenReserva ?? 'walkin',
      facturable: dto.facturable,
      habitaciones: [
        {
          habitacionId: dto.habitacionId,
          nroPersonas: dto.nroPersonas,
          tipoAlquiler: 'pernocte',
          checkinPrevisto: checkinDate.toISOString(),
          checkoutPrevisto: checkoutPrevisto.toISOString(),
          tarifaDiaManual: dto.tarifaDia,
          diasManual: checkoutElegido ? undefined : dto.dias,
          cobroEarly,
          incluyeDesayuno: dto.incluyeDesayuno,
          cocheraId: dto.cocheraId,
          vehiculoMarca: dto.vehiculoMarca,
          vehiculoTipo: dto.vehiculoTipo,
          vehiculoPlaca: dto.vehiculoPlaca,
          observaciones: dto.observaciones,
        },
      ],
    };

    const reserva = await this.reservasService.crear(client, hotelId, reservaDto, personalId);
    const reservaHabitacionId = (reserva as any).reserva_habitacion[0].id;

    return this.checkin(client, hotelId, { reservaHabitacionId }, personalId, {
      validarFechaHoy: false,
    });
  }

  /**
   * Registra un cargo o abono en el libro único de movimientos_cuenta
   * (ver CLAUDE.md 3.3). 'pago', y 'consumo_bazar'/'desayuno'/'cargo_mascota'
   * pagados al momento, generan además un ingreso en la caja de la sesión
   * de turno abierta del usuario.
   */
  async registrarMovimiento(
    client: SupabaseClient,
    hotelId: string,
    estadiaId: string,
    dto: RegistrarMovimientoDto,
    personalId: string,
  ) {
    const estadia = await this.cargarEstadiaHotel(client, hotelId, estadiaId);

    if (estadia.estado_actual === 'finalizada') {
      if (dto.tipo !== 'pago' && dto.tipo !== 'ajuste') {
        throw new BadRequestException(
          'La estadía ya finalizó; solo se pueden registrar pagos o ajustes de saldo pendiente.',
        );
      }
      // Una vez saldada la deuda, una estadía finalizada queda congelada
      // por completo: ya no hay nada que cobrar ni que corregir.
      if (Number(estadia.saldo) <= 0) {
        throw new BadRequestException(
          'Esta estadía ya finalizó y no tiene saldo pendiente; no se pueden registrar más movimientos.',
        );
      }
    }

    if (dto.tipo === 'consumo_bazar' && !dto.productoId) {
      throw new BadRequestException('consumo_bazar requiere productoId');
    }
    if (dto.tipo === 'desayuno' && !dto.tipoDesayunoId) {
      throw new BadRequestException('desayuno requiere tipoDesayunoId');
    }
    if (dto.tipo !== 'ajuste' && dto.monto < 0) {
      throw new BadRequestException(
        'El monto debe ser un valor positivo; el signo se calcula según el tipo de movimiento',
      );
    }

    // Pago en dólares: el monto que llega en dto.monto está en USD -- se
    // convierte a soles con el tipo de cambio (compra, porque el hotel
    // está recibiendo dólares del huésped) vigente antes de tocar el
    // saldo/caja, que siempre quedan en una sola moneda (soles).
    let montoPago = dto.monto;
    let monedaPago: 'PEN' | 'USD' | undefined;
    let montoOriginalUsd: number | undefined;
    let tipoCambioAplicado: number | undefined;
    if (dto.tipo === 'pago' && dto.moneda === 'USD') {
      const tc = await this.tipoCambioService.obtenerVigente(client);
      if (!tc) {
        throw new BadRequestException(
          'No hay un tipo de cambio configurado; el administrador debe ingresarlo en Configuración → Tipo de cambio antes de registrar pagos en dólares.',
        );
      }
      monedaPago = 'USD';
      montoOriginalUsd = dto.monto;
      tipoCambioAplicado = Number(tc.valor_compra);
      montoPago = Number((dto.monto * tipoCambioAplicado).toFixed(2));
    }

    // Un pago no puede dejar el saldo en negativo (el huésped pagando de más
    // sin que exista esa deuda). Si de verdad pagó de más y hay que
    // devolverle algo, eso se resuelve con un 'ajuste', no fingiendo que
    // debía más de lo que realmente debía.
    if (dto.tipo === 'pago' && montoPago > Number(estadia.saldo) + 0.01) {
      throw new BadRequestException(
        `El pago (S/. ${montoPago.toFixed(2)}) no puede ser mayor que la deuda actual (S/. ${Number(estadia.saldo).toFixed(2)})`,
      );
    }

    const esVentaConCatalogo = dto.tipo === 'consumo_bazar' || dto.tipo === 'desayuno';
    // cargo_mascota (cobro puntual por mascota, distinto del cargo
    // automático por día 'mascota' que ya trae la reserva -- ver
    // registrar-movimiento.dto.ts) no tiene catálogo (es un cargo fijo, sin
    // productoId/tipoDesayunoId) pero se puede pagar al momento igual que
    // bazar/desayuno, generando su propio ingreso de caja en vez de quedar
    // como deuda pendiente.
    const permitePagoAlMomento = esVentaConCatalogo || dto.tipo === 'cargo_mascota';
    const montoFinal = dto.tipo === 'pago' ? -Math.abs(montoPago) : montoPago;
    const pagadoAlMomento = permitePagoAlMomento ? (dto.pagadoAlMomento ?? true) : false;
    const generaCaja = dto.tipo === 'pago' || (permitePagoAlMomento && pagadoAlMomento);

    let sesionTurnoId: string | undefined;
    if (generaCaja) {
      if (!dto.metodoPago) {
        throw new BadRequestException(
          'metodoPago es requerido para movimientos que generan ingreso de caja',
        );
      }
      sesionTurnoId = await this.obtenerSesionAbierta(client, hotelId, personalId);
    }

    // Para consumo_bazar y desayuno, las notas se arman con el nombre del
    // producto/tipo (y la cantidad si es más de 1) en vez de depender de que
    // el personal lo tipee, así queda visible en el libro qué se vendió.
    let notasCargo = dto.notas;
    if (esVentaConCatalogo) {
      const tabla = dto.tipo === 'consumo_bazar' ? 'productos_bazar' : 'tipos_desayuno';
      const id = dto.tipo === 'consumo_bazar' ? dto.productoId : dto.tipoDesayunoId;
      const { data: item, error: itemError } = await client
        .from(tabla)
        .select('nombre')
        .eq('id', id)
        .maybeSingle();
      if (itemError) throw itemError;
      if (!item) {
        throw new NotFoundException(
          dto.tipo === 'consumo_bazar' ? 'Producto de bazar no encontrado' : 'Tipo de desayuno no encontrado',
        );
      }

      const cantidad = dto.cantidad ?? 1;
      const descripcion = `${item.nombre}${cantidad > 1 ? ` x${cantidad}` : ''}`;
      notasCargo = dto.notas ? `${descripcion} — ${dto.notas}` : descripcion;
    } else if (dto.tipo === 'cargo_mascota' && !dto.notas) {
      notasCargo = 'Mascota';
    }
    if (monedaPago === 'USD') {
      const refUsd = `Pago en USD $${montoOriginalUsd!.toFixed(2)} al T.C. compra ${tipoCambioAplicado!.toFixed(3)} = S/. ${montoPago.toFixed(2)}`;
      notasCargo = dto.notas ? `${refUsd} — ${dto.notas}` : refUsd;
    }

    const movimientoCargoId = await this.insertarMovimiento(client, estadiaId, {
      tipo: dto.tipo,
      monto: montoFinal,
      metodoPago: dto.metodoPago,
      productoId: dto.productoId,
      tipoDesayunoId: dto.tipoDesayunoId,
      pagadoAlMomento,
      sesionTurnoId,
      notas: notasCargo,
      registradoPor: personalId,
      monedaPago,
      montoOriginal: montoOriginalUsd,
      tipoCambioAplicado,
    });

    // La venta con catálogo (bazar/desayuno) o el cargo_mascota, pagados al
    // momento, generan además el pago que compensa esa deuda en el libro de
    // la estadía (antes solo se registraba el ingreso en caja y el cargo
    // quedaba como pendiente). Ese pago compensatorio -- no el cargo -- es
    // el que corresponde al ingreso de caja de más abajo.
    let movimientoPagoId = movimientoCargoId;
    if (permitePagoAlMomento && pagadoAlMomento) {
      movimientoPagoId = await this.insertarMovimiento(client, estadiaId, {
        tipo: 'pago',
        monto: -Math.abs(dto.monto),
        metodoPago: dto.metodoPago,
        registradoPor: personalId,
        notas: `Pago: ${notasCargo}`,
      });
    }

    if (generaCaja && sesionTurnoId) {
      const conceptoCaja =
        dto.tipo === 'pago'
          ? 'Pago de huésped'
          : dto.tipo === 'desayuno'
            ? 'Desayuno pagado al momento'
            : dto.tipo === 'cargo_mascota'
              ? 'Cargo por mascota pagado al momento'
              : 'Consumo de bazar pagado al momento';

      // El cierre de caja (Caja.tsx) lista los movimientos de todas las
      // habitaciones juntos -- "concepto" no puede tocarse porque Reportes
      // (categoriaTipoIngreso) y el propio Caja.tsx (etiquetaConcepto) hacen
      // match exacto contra estos textos fijos para clasificar los ingresos.
      // La referencia de habitación/huésped va en "notas" en su lugar, que
      // ya se muestra en su propia columna en Caja.tsx y en la liquidación
      // impresa.
      const habNumero = estadia.reserva_habitacion.habitaciones?.hab_numero;
      const huesped = estadia.reserva_habitacion.reservas.huespedes;
      const referenciaHabitacion =
        habNumero != null
          ? `Hab. ${habNumero}${huesped ? ` - ${huesped.nombres} ${huesped.apellidos}` : ''}`
          : null;
      const notasCaja = [referenciaHabitacion, notasCargo].filter(Boolean).join(' — ') || null;

      const { error: cajaError } = await client.from('movimientos_caja').insert({
        sesion_turno_id: sesionTurnoId,
        tipo: 'ingreso',
        monto: Math.abs(montoPago),
        concepto: conceptoCaja,
        metodo_pago: dto.metodoPago,
        notas: notasCaja,
        moneda_pago: monedaPago ?? null,
        monto_original: montoOriginalUsd ?? null,
        tipo_cambio_aplicado: tipoCambioAplicado ?? null,
        // Vínculo hacia el movimiento del lado de la estadía que representa
        // este mismo pago, para que editarMovimiento() pueda propagar aquí
        // una corrección de monto/método/notas (ver migracion_link_movimiento_caja.sql).
        movimiento_cuenta_id: movimientoPagoId,
      });
      if (cajaError) throw cajaError;
    }

    // Una sola vez, después del cargo y (si aplica) su pago compensatorio
    // -- ver comentario en insertarMovimiento().
    await this.recalcularSaldo(client, estadiaId);

    return this.obtenerDetalle(client, hotelId, estadiaId);
  }

  async listar(client: SupabaseClient, hotelId: string, filtros: ListarEstadiasQueryDto) {
    const busqueda = filtros.busqueda?.trim().replace(/[,()%]/g, '');

    // Antes se buscaba primero en `huespedes` y se armaba un filtro
    // `.in(reservas.huesped_id, [...])` con los ids encontrados -- con un
    // término corto (ej. una sola letra) esa lista podía tener cientos de
    // ids y la URL de la consulta reventaba (500). Filtrar directo sobre la
    // tabla embebida evita ese problema porque nunca viaja una lista de ids
    // por la URL. `huespedes!inner` (en vez del left join normal) solo se
    // usa cuando hay término de búsqueda, para no excluir de la lista a las
    // reservas a nombre de una empresa (huesped_id null) cuando no se busca
    // nada.
    const embedHuespedes = busqueda ? 'huespedes!inner' : 'huespedes';

    // Función local para no repetir los mismos filtros dos veces: primero
    // se usa para contar cuántos registros hay en total (y así saber si la
    // página pedida existe de verdad) y después, ya acotada, para traer los
    // datos. PostgREST devuelve error 416 ("Requested range not
    // satisfiable") si se pide un .range() más allá de las filas que
    // existen -- por eso el conteo va primero.
    const construirQuery = (opciones: { count: 'exact' | false; head?: boolean }) => {
      let q = client
        .from('reserva_habitacion')
        .select(
          `
          id, habitacion_id, tipo_alquiler, incluye_desayuno, tarifa_dia,
          fecha_hora_checkin_prevista, fecha_hora_checkout_prevista,
          habitaciones!inner(hab_numero, piso),
          reservas!inner(hotel_id, huesped_id, ${embedHuespedes}(nombres, apellidos, tipo_doc, nro_doc, telefono, ruc, razon_social)),
          estadias!inner(id, estado_actual, saldo, checkin_real, checkout_real, facturable)
        `,
          opciones.count ? { count: opciones.count, head: opciones.head ?? false } : {},
        )
        .eq('reservas.hotel_id', hotelId);

      if (busqueda) {
        // Varias palabras (ej. "carlos rios"): cada palabra debe matchear
        // ALGÚN campo, no necesariamente el mismo -- así encuentra a Carlos
        // (nombres) Rios (apellidos) aunque ningún campo individual
        // contenga el texto completo. Encadenar un .or() por palabra las
        // combina con AND entre sí (comportamiento por defecto de
        // PostgREST al encadenar filtros).
        for (const palabra of busqueda.split(/\s+/)) {
          q = q.or(
            `nombres.ilike.%${palabra}%,apellidos.ilike.%${palabra}%,nro_doc.ilike.%${palabra}%,ruc.ilike.%${palabra}%,razon_social.ilike.%${palabra}%`,
            { referencedTable: 'reservas.huespedes' },
          );
        }
      }
      if (filtros.estado) {
        q = q.eq('estadias.estado_actual', filtros.estado);
      }
      if (filtros.conSaldo) {
        q = q.gt('estadias.saldo', 0);
      }
      if (filtros.facturable !== undefined) {
        q = q.eq('estadias.facturable', filtros.facturable === 'true');
      }
      if (filtros.habNumero) {
        q = q.eq('habitaciones.hab_numero', Number(filtros.habNumero));
      }
      if (filtros.checkinDesde) {
        q = q.gte('fecha_hora_checkin_prevista', this.fechaLimaAInstante(filtros.checkinDesde).toISOString());
      }
      if (filtros.checkinHasta) {
        const hastaExclusivo = new Date(
          this.fechaLimaAInstante(filtros.checkinHasta).getTime() + 24 * 60 * 60 * 1000,
        );
        q = q.lt('fecha_hora_checkin_prevista', hastaExclusivo.toISOString());
      }
      return q;
    };

    // Paginación de 100 en 100 solo para 'finalizada' -- es el único
    // estado cuyo historial crece sin límite; pendiente/en_curso siempre
    // están acotados a lo que hay activo hoy, así que se siguen trayendo
    // completos.
    //
    // Esta rama NO puede reusar construirQuery(): esa consulta parte DE
    // reserva_habitacion y trae estadias como recurso embebido (relación
    // "a uno"), y en PostgREST el .order(col, { referencedTable }) solo
    // reordena recursos embebidos "a muchos" -- en una relación "a uno" no
    // tiene ningún efecto sobre el orden de las filas del nivel superior.
    // Resultado real: .range() paginaba reserva_habitacion en un orden
    // esencialmente arbitrario (no por checkout_real), así que una
    // estadía recién finalizada podía caer en cualquier página en vez de
    // aparecer primero -- el bug reportado ("la habitación que salió hoy
    // no aparece en el filtro"). La solución es partir DE estadias, donde
    // checkout_real ya es una columna del nivel superior y el .order() sí
    // ordena las filas que se van a paginar.
    if (filtros.estado === 'finalizada') {
      // Búsqueda por nombre/doc Y/O por N° de habitación, resueltas ANTES y
      // APARTE del resto de filtros: PostgREST devuelve 500 ("Internal
      // server error" genérico, reportado en producción) con un filtro a 2+
      // niveles de profundidad (reserva_habitacion.habitaciones.hab_numero,
      // reserva_habitacion.reservas.huespedes) cuando hay más de un embed
      // `!inner` hermano en el mismo nivel -- justo el caso acá, porque
      // `estadias` es la tabla de nivel superior (necesario para que el
      // .order('checkout_real') de más abajo sí reordene filas -- ver el
      // comentario grande unas líneas arriba) y `reserva_habitacion` embebe
      // a la vez `habitaciones!inner` y `reservas!inner`. El filtro a 1 nivel
      // (habitaciones.hab_numero, reservas.huespedes) sí funciona, ya
      // probado en construirQuery(): se reusa ese mismo patrón partiendo de
      // reserva_habitacion para obtener primero los IDs de estadía que
      // calzan, recién con esos IDs se arma/pagina/ordena la consulta real
      // sobre estadias con un simple .in('id', ...).
      let idsEstadiaFiltrados: string[] | null = null;
      if (busqueda || filtros.habNumero) {
        // huespedes!inner solo cuando hay texto de búsqueda (igual que
        // embedHuespedes en construirQuery()) -- con el join normal, filtrar
        // solo por habitación no excluye reservas a nombre de una empresa
        // (huesped_id null).
        const embedHuespedesFiltro = busqueda ? 'huespedes!inner' : 'huespedes';
        let qBusqueda = client
          .from('reserva_habitacion')
          .select(
            `estadias!inner(id), habitaciones!inner(hab_numero),
             reservas!inner(hotel_id, ${embedHuespedesFiltro}(nombres, apellidos, nro_doc, ruc, razon_social))`,
          )
          .eq('reservas.hotel_id', hotelId)
          .eq('estadias.estado_actual', 'finalizada');
        if (busqueda) {
          // Tope defensivo solo para texto libre: un término corto podría
          // matchear cientos de huéspedes de TODO el hotel (ver
          // LIMITE_BUSQUEDA_FINALIZADAS más arriba). Filtrar por habitación
          // ya acota el resultado solo a esa habitación puntual, así que no
          // necesita el mismo tope.
          qBusqueda = qBusqueda.limit(LIMITE_BUSQUEDA_FINALIZADAS);
          for (const palabra of busqueda.split(/\s+/)) {
            qBusqueda = qBusqueda.or(
              `nombres.ilike.%${palabra}%,apellidos.ilike.%${palabra}%,nro_doc.ilike.%${palabra}%,ruc.ilike.%${palabra}%,razon_social.ilike.%${palabra}%`,
              { referencedTable: 'reservas.huespedes' },
            );
          }
        }
        if (filtros.habNumero) {
          qBusqueda = qBusqueda.eq('habitaciones.hab_numero', Number(filtros.habNumero));
        }
        if (filtros.checkinDesde) {
          qBusqueda = qBusqueda.gte(
            'fecha_hora_checkin_prevista',
            this.fechaLimaAInstante(filtros.checkinDesde).toISOString(),
          );
        }
        if (filtros.checkinHasta) {
          const hastaExclusivo = new Date(
            this.fechaLimaAInstante(filtros.checkinHasta).getTime() + 24 * 60 * 60 * 1000,
          );
          qBusqueda = qBusqueda.lt('fecha_hora_checkout_prevista', hastaExclusivo.toISOString());
        }
        const { data: filas, error: busquedaError } = await qBusqueda;
        if (busquedaError) throw busquedaError;
        idsEstadiaFiltrados = (filas ?? []).map((f: any) => f.estadias.id);
        if (idsEstadiaFiltrados.length === 0) {
          return { data: [], total: 0 };
        }
      }

      const construirQueryFinalizada = (opciones: { count: 'exact' | false; head?: boolean }) => {
        let q = client
          .from('estadias')
          .select(
            `
            id, estado_actual, saldo, checkin_real, checkout_real, facturable,
            reserva_habitacion!inner(
              id, habitacion_id, tipo_alquiler, incluye_desayuno, tarifa_dia,
              fecha_hora_checkin_prevista, fecha_hora_checkout_prevista,
              habitaciones!inner(hab_numero, piso),
              reservas!inner(hotel_id, huesped_id, huespedes(nombres, apellidos, tipo_doc, nro_doc, telefono, ruc, razon_social))
            )
          `,
            opciones.count ? { count: opciones.count, head: opciones.head ?? false } : {},
          )
          .eq('reserva_habitacion.reservas.hotel_id', hotelId)
          .eq('estado_actual', 'finalizada');

        if (idsEstadiaFiltrados) {
          q = q.in('id', idsEstadiaFiltrados);
        }
        if (filtros.conSaldo) {
          q = q.gt('saldo', 0);
        }
        if (filtros.facturable !== undefined) {
          q = q.eq('facturable', filtros.facturable === 'true');
        }
        // filtros.habNumero ya se resolvió arriba (idsEstadiaFiltrados) --
        // filtrarlo OTRA VEZ acá, directo sobre
        // reserva_habitacion.habitaciones.hab_numero, es lo que causaba el
        // 500: dos embeds `!inner` hermanos (habitaciones Y reservas) bajo
        // reserva_habitacion, cada uno con su propio filtro anidado al mismo
        // tiempo, es una combinación que PostgREST no resuelve bien acá.
        if (filtros.checkinDesde) {
          q = q.gte(
            'reserva_habitacion.fecha_hora_checkin_prevista',
            this.fechaLimaAInstante(filtros.checkinDesde).toISOString(),
          );
        }
        if (filtros.checkinHasta) {
          const hastaExclusivo = new Date(
            this.fechaLimaAInstante(filtros.checkinHasta).getTime() + 24 * 60 * 60 * 1000,
          );
          q = q.lt('reserva_habitacion.fecha_hora_checkout_prevista', hastaExclusivo.toISOString());
        }
        return q;
      };

      const { count, error: countError } = await construirQueryFinalizada({ count: 'exact', head: true });
      if (countError) throw countError;
      const total = count ?? 0;
      const porPagina = 100;

      if (total === 0) {
        return { data: [], total: 0 };
      }

      const totalPaginas = Math.max(1, Math.ceil(total / porPagina));
      const pagina = Math.min(totalPaginas, Math.max(1, Number(filtros.pagina) || 1));

      const { data, error } = await construirQueryFinalizada({ count: false })
        .order('checkout_real', { ascending: false })
        .range((pagina - 1) * porPagina, pagina * porPagina - 1);
      if (error) throw error;

      // Se acomoda de vuelta a la forma que espera el frontend (la misma
      // que devuelve construirQuery(): filas de reserva_habitacion con
      // "estadias" anidado), para no tener que tocar nada del lado del
      // cliente.
      const dataAcomodada = (data ?? []).map((e: any) => {
        const { reserva_habitacion, ...estadiaFields } = e;
        return { ...reserva_habitacion, estadias: estadiaFields };
      });

      return { data: dataAcomodada, total };
    }

    const { data, error, count } = await construirQuery({ count: 'exact' });
    if (error) throw error;
    return { data: data ?? [], total: count ?? data?.length ?? 0 };
  }

  // Convierte una fecha 'YYYY-MM-DD' (elegida en un <input type="date">, que
  // el recepcionista piensa en hora Lima) al instante UTC real de esa
  // medianoche en Lima -- mismo criterio que calcularCheckoutPrevisto() más
  // abajo, para no repetir el bug de comparar contra medianoche UTC.
  private fechaLimaAInstante(fechaYMD: string): Date {
    const [anio, mes, dia] = fechaYMD.split('-').map(Number);
    const relojLima = new Date(Date.UTC(anio, mes - 1, dia, 0, 0, 0, 0));
    return desdeRelojLima(relojLima);
  }

  async obtenerDetalle(client: SupabaseClient, hotelId: string, estadiaId: string) {
    // En paralelo: la consulta de movimientos no depende del resultado de
    // cargarEstadiaHotel() (solo necesita estadiaId, ya conocido) -- se
    // llama al final de CADA operación de escritura de este servicio
    // (checkin, checkout, pagos, etc.), así que ahorrar un viaje acá se
    // multiplica por todas ellas.
    const [estadia, { data: movimientos, error }] = await Promise.all([
      this.cargarEstadiaHotel(client, hotelId, estadiaId),
      client
        .from('movimientos_cuenta')
        .select('*, personal(nombre)')
        .eq('estadia_id', estadiaId)
        .order('fecha', { ascending: true }),
    ]);
    if (error) throw error;

    return { ...estadia, movimientos: movimientos ?? [] };
  }

  /**
   * Anula un cargo (cuenta por cobrar) ya registrado: pone su monto en 0 y
   * deja constancia en notas de quién lo anuló, sin borrar el registro (se
   * conserva el histórico de qué se cobró originalmente). Excepción
   * deliberada al principio de "nunca editar movimientos ya posteados" de
   * este libro (ver `actualizar()`/CLAUDE.md): ahí se pidió explícitamente
   * poder anular en la misma fila, no agregar un movimiento compensatorio.
   * Solo aplica a cargos (monto > 0); los pagos (monto < 0) no se anulan
   * por aquí porque eso resucitaría una deuda ya saldada -- si un pago se
   * registró mal, se corrige con un 'ajuste'.
   */
  async anularMovimiento(
    client: SupabaseClient,
    hotelId: string,
    estadiaId: string,
    movimientoId: string,
    personalId: string,
  ) {
    const estadia = await this.cargarEstadiaHotel(client, hotelId, estadiaId);
    if (estadia.estado_actual === 'finalizada') {
      throw new BadRequestException(
        'No se puede anular un cargo de una estadía finalizada; el libro de una estadía ya cerrada no se corrige, solo se cobra el saldo pendiente si lo tuviera.',
      );
    }

    const { data: movimiento, error: movError } = await client
      .from('movimientos_cuenta')
      .select('id, monto, notas')
      .eq('id', movimientoId)
      .eq('estadia_id', estadiaId)
      .maybeSingle();
    if (movError) throw movError;
    if (!movimiento) {
      throw new NotFoundException('Movimiento no encontrado en esta estadía');
    }
    if (Number(movimiento.monto) <= 0) {
      throw new BadRequestException(
        'Solo se pueden anular cargos (cuentas por cobrar); este movimiento ya está anulado o es un pago',
      );
    }

    const { data: personal, error: personalError } = await client
      .from('personal')
      .select('nombre')
      .eq('id', personalId)
      .maybeSingle();
    if (personalError) throw personalError;
    const nombreAnulador = personal?.nombre ?? 'usuario desconocido';

    const notasNuevas = movimiento.notas
      ? `${movimiento.notas} — Anulado por ${nombreAnulador}`
      : `Anulado por ${nombreAnulador}`;

    const { error: updError } = await client
      .from('movimientos_cuenta')
      .update({ monto: 0, notas: notasNuevas })
      .eq('id', movimientoId);
    if (updError) throw updError;

    await this.recalcularSaldo(client, estadiaId);

    return this.obtenerDetalle(client, hotelId, estadiaId);
  }

  /**
   * Edición directa del monto de un movimiento (cargo o pago), reservada a
   * administradores -- a diferencia de `anularMovimiento()` (que solo pone
   * el monto en 0), esto permite corregirlo a cualquier valor. Deja
   * constancia en notas de quién lo modificó, el monto anterior y cuándo,
   * sin restricción por estado de la estadía (es la herramienta de
   * corrección para cuando algo se cobró o se registró mal, incluso
   * después de finalizada).
   */
  async editarMovimiento(
    client: SupabaseClient,
    hotelId: string,
    estadiaId: string,
    movimientoId: string,
    dto: EditarMovimientoDto,
    personalId: string,
  ) {
    await this.cargarEstadiaHotel(client, hotelId, estadiaId);

    const { data: movimiento, error: movError } = await client
      .from('movimientos_cuenta')
      .select('id, monto, metodo_pago, notas')
      .eq('id', movimientoId)
      .eq('estadia_id', estadiaId)
      .maybeSingle();
    if (movError) throw movError;
    if (!movimiento) {
      throw new NotFoundException('Movimiento no encontrado en esta estadía');
    }

    const { data: personal, error: personalError } = await client
      .from('personal')
      .select('nombre')
      .eq('id', personalId)
      .maybeSingle();
    if (personalError) throw personalError;
    const nombreAdmin = personal?.nombre ?? 'usuario desconocido';

    const notaCambio = `Modificado por el administrador ${nombreAdmin} (monto anterior: ${Number(movimiento.monto).toFixed(2)}, método anterior: ${movimiento.metodo_pago ?? '—'}) el ${fechaHoraLimaTexto(new Date())}`;
    // dto.notas reemplaza el texto base de la nota (para que el admin pueda
    // corregirla directamente); el recordatorio de auditoría se agrega
    // siempre, sobre ese texto base.
    const notasBase = dto.notas !== undefined ? dto.notas : movimiento.notas;
    const notasNuevas = notasBase ? `${notasBase} — ${notaCambio}` : notaCambio;

    const { error: updError } = await client
      .from('movimientos_cuenta')
      .update({
        monto: dto.monto,
        metodo_pago: dto.metodoPago ?? movimiento.metodo_pago,
        notas: notasNuevas,
      })
      .eq('id', movimientoId);
    if (updError) throw updError;

    // Un pago que generó ingreso de caja tiene una fila espejo en
    // movimientos_caja (ver registrarMovimiento) -- si existe, se corrige
    // también para que el reporte de Caja no quede desactualizado.
    // movimientos_caja no tiene policy de UPDATE (solo select/insert), así
    // que este ajuste necesita el cliente de service-role, igual que
    // CajaService.editarMovimiento().
    const { error: cajaUpdError } = await this.supabase
      .getServiceClient()
      .from('movimientos_caja')
      .update({
        monto: Math.abs(dto.monto),
        metodo_pago: dto.metodoPago ?? movimiento.metodo_pago,
        notas: notasNuevas,
      })
      .eq('movimiento_cuenta_id', movimientoId);
    if (cajaUpdError) throw cajaUpdError;

    await this.recalcularSaldo(client, estadiaId);

    return this.obtenerDetalle(client, hotelId, estadiaId);
  }

  /**
   * Notas libres de recepción sobre el huésped actual (incidencias, hora
   * de desayuno, algo que se le prestó, etc). Vive en
   * reserva_habitacion.observaciones -- ya existía el campo, solo faltaba
   * un endpoint para editarlo desde el panel de habitaciones.
   */
  async actualizarNotas(
    client: SupabaseClient,
    hotelId: string,
    estadiaId: string,
    dto: ActualizarNotasDto,
  ) {
    const estadia = await this.cargarEstadiaHotel(client, hotelId, estadiaId);

    // .trim() antes de decidir si está "vacío" -- mismo motivo que
    // HabitacionesService.actualizarNotas(): un " " suelto queda
    // "verdadero" para `notas || '+ nota'` en NotasCelda (Habitaciones.tsx)
    // y la celda se ve en blanco en vez de mostrar "+ nota".
    const { error } = await client
      .from('reserva_habitacion')
      .update({ observaciones: dto.notas.trim() || null })
      .eq('id', estadia.reserva_habitacion.id);
    if (error) throw error;

    return { ok: true };
  }

  /**
   * Editar una estadía en curso desde su detalle: cambiar la tarifa diaria
   * (rige hacia adelante, ej. para el cálculo de late; no toca cargos ya
   * registrados) y/o agregar días (extiende fecha_hora_checkout_prevista y
   * genera el cargo de alquiler de esos días nuevos como un movimiento
   * aparte, igual que cualquier otro cargo del libro); también asignar o
   * quitar la cochera del huésped (la cochera nueva debe estar 'disponible',
   * y la anterior queda 'disponible' de nuevo) y guardar los datos de su
   * vehículo (marca/tipo/placa). No genera ningún cargo automático por la
   * cochera -- si es externa/paga, se registra igual que cualquier otro
   * servicio con el tipo 'cochera' del formulario de movimientos.
   */
  async actualizar(
    client: SupabaseClient,
    hotelId: string,
    estadiaId: string,
    dto: ActualizarEstadiaDto,
    personalId: string,
  ) {
    if (
      dto.tarifaDiaNueva === undefined &&
      dto.diasAdicionales === undefined &&
      dto.checkoutPrevistoNuevo === undefined &&
      dto.cocheraId === undefined &&
      !dto.quitarCochera &&
      dto.vehiculoMarca === undefined &&
      dto.vehiculoTipo === undefined &&
      dto.vehiculoPlaca === undefined &&
      dto.nroPersonas === undefined &&
      dto.incluyeDesayuno === undefined &&
      dto.nuevoHuespedId === undefined &&
      dto.facturable === undefined &&
      dto.origen === undefined &&
      dto.observaciones === undefined
    ) {
      throw new BadRequestException('No se enviaron cambios');
    }

    const estadia = await this.cargarEstadiaHotel(client, hotelId, estadiaId);
    if (estadia.estado_actual !== 'en_curso') {
      throw new BadRequestException(
        `No se puede editar: la estadía está en estado '${estadia.estado_actual}'`,
      );
    }

    if (dto.nuevoHuespedId && dto.nuevoHuespedId !== estadia.reserva_habitacion.reservas.huesped_id) {
      const { data: huespedNuevo, error: huespedError } = await client
        .from('huespedes')
        .select('id, hotel_id')
        .eq('id', dto.nuevoHuespedId)
        .maybeSingle();
      if (huespedError) throw huespedError;
      if (!huespedNuevo || huespedNuevo.hotel_id !== hotelId) {
        throw new NotFoundException('Huésped no encontrado en este hotel');
      }
      const { error: reasignarError } = await client
        .from('reservas')
        .update({ huesped_id: dto.nuevoHuespedId })
        .eq('id', estadia.reserva_habitacion.reservas.id);
      if (reasignarError) throw reasignarError;
    }

    // El canal de contacto (origen) vive en 'reservas', no en
    // 'reserva_habitacion' -- se guarda con su propio update, igual que
    // nuevoHuespedId más arriba.
    if (dto.origen !== undefined) {
      const { error: origenError } = await client
        .from('reservas')
        .update({ origen: dto.origen })
        .eq('id', estadia.reserva_habitacion.reservas.id);
      if (origenError) throw origenError;
    }

    const tarifaFinal = dto.tarifaDiaNueva ?? Number(estadia.reserva_habitacion.tarifa_dia);

    if (dto.tarifaDiaNueva !== undefined) {
      const precioCosto = await this.obtenerPrecioCosto(
        client,
        estadia.reserva_habitacion.habitacion_id,
      );
      if (precioCosto > 0 && dto.tarifaDiaNueva < precioCosto) {
        throw new BadRequestException(
          `La tarifa (S/. ${dto.tarifaDiaNueva}) no puede ser menor al precio de costo configurado para este tipo de habitación (S/. ${precioCosto})`,
        );
      }
    }

    const cambiosLinea: Record<string, unknown> = {};
    if (dto.tarifaDiaNueva !== undefined) cambiosLinea.tarifa_dia = dto.tarifaDiaNueva;
    if (dto.nroPersonas !== undefined) cambiosLinea.nro_personas = dto.nroPersonas;
    if (dto.incluyeDesayuno !== undefined) cambiosLinea.incluye_desayuno = dto.incluyeDesayuno;
    if (dto.observaciones !== undefined) cambiosLinea.observaciones = dto.observaciones;

    // Dos formas de tocar la salida programada, mutuamente excluyentes:
    // diasAdicionales es un delta relativo (ej. "+1 día"); checkoutPrevistoNuevo
    // fija una fecha/hora absoluta (ej. adelantarla a hoy a una hora puntual,
    // no solo "un día menos" preservando la hora que ya tenía). Cualquiera de
    // los dos termina resolviendo el mismo par (diasDelta, nuevoCheckout) que
    // alimenta tanto el update de la línea como el cobro/ajuste de abajo.
    let diasDelta: number | undefined;
    let nuevoCheckout: Date | undefined;

    if (dto.checkoutPrevistoNuevo !== undefined || dto.diasAdicionales) {
      const { data: rhActual, error: rhError } = await client
        .from('reserva_habitacion')
        .select('dias, fecha_hora_checkout_prevista')
        .eq('id', estadia.reserva_habitacion.id)
        .single();
      if (rhError) throw rhError;

      if (dto.checkoutPrevistoNuevo !== undefined) {
        const checkinReal = new Date(estadia.checkin_real!);
        nuevoCheckout = new Date(dto.checkoutPrevistoNuevo);
        if (nuevoCheckout <= checkinReal) {
          throw new BadRequestException('La fecha/hora de salida programada debe ser posterior al check-in.');
        }
        // Días de CALENDARIO en Lima, no horas exactas desde el check-in real
        // -- mismo criterio que ReservasService.calcularDias() (ver ese
        // comentario): si se usaran horas exactas, una llegada temprana (ya
        // cobrada aparte como 'early') inflaba el número de días cuando la
        // salida se programaba a la hora estándar del hotel.
        const checkinRealLima = comoRelojLima(checkinReal);
        const nuevoCheckoutLima = comoRelojLima(nuevoCheckout);
        const checkinFecha = Date.UTC(
          checkinRealLima.getUTCFullYear(),
          checkinRealLima.getUTCMonth(),
          checkinRealLima.getUTCDate(),
        );
        const checkoutFecha = Date.UTC(
          nuevoCheckoutLima.getUTCFullYear(),
          nuevoCheckoutLima.getUTCMonth(),
          nuevoCheckoutLima.getUTCDate(),
        );
        const diasNuevosTotal = Math.max(1, Math.round((checkoutFecha - checkinFecha) / (24 * 60 * 60 * 1000)));
        diasDelta = diasNuevosTotal - Number(rhActual.dias);
      } else {
        // Solo se llega acá cuando dto.diasAdicionales fue truthy (ver la
        // condición del if de arriba), nunca undefined ni 0.
        diasDelta = dto.diasAdicionales!;
        nuevoCheckout = new Date(
          new Date(rhActual.fecha_hora_checkout_prevista).getTime() + diasDelta * 24 * 60 * 60 * 1000,
        );
      }

      const diasNuevos = Number(rhActual.dias) + diasDelta;
      if (diasNuevos < 1) {
        throw new BadRequestException(
          `No se puede reducir: la estadía quedaría con ${diasNuevos} día(s). El mínimo es 1 día.`,
        );
      }

      if (nuevoCheckout.getTime() <= Date.now()) {
        // Si el checkout corregido quedara en el pasado, procesarSalidasVencidas()
        // (que corre solo, ver más abajo) lo volvería a extender apenas
        // pase 1 hora -- deshaciendo la corrección sin que nadie se dé
        // cuenta. Mejor rechazarlo con un mensaje claro que dejar ese
        // comportamiento confuso.
        throw new BadRequestException(
          'No se puede fijar esa salida: quedaría en el pasado (el sistema la volvería a extender sola). Elige una fecha/hora futura, o corrige la hora de check-in primero.',
        );
      }

      cambiosLinea.dias = diasNuevos;
      cambiosLinea.fecha_hora_checkout_prevista = nuevoCheckout.toISOString();
    }

    const cocheraActualId = estadia.reserva_habitacion.cochera_id;

    if (dto.quitarCochera) {
      if (cocheraActualId) {
        const { error } = await client
          .from('cocheras')
          .update({ estado: 'disponible' })
          .eq('id', cocheraActualId);
        if (error) throw error;
      }
      cambiosLinea.cochera_id = null;
    } else if (dto.cocheraId !== undefined && dto.cocheraId !== cocheraActualId) {
      const { data: cocheraNueva, error: cocheraError } = await client
        .from('cocheras')
        .select('id, estado, hotel_id')
        .eq('id', dto.cocheraId)
        .maybeSingle();
      if (cocheraError) throw cocheraError;
      if (!cocheraNueva || cocheraNueva.hotel_id !== hotelId) {
        throw new NotFoundException('Cochera no encontrada en este hotel');
      }
      if (cocheraNueva.estado !== 'disponible') {
        throw new BadRequestException('Esa cochera ya está ocupada');
      }

      if (cocheraActualId) {
        const { error } = await client
          .from('cocheras')
          .update({ estado: 'disponible' })
          .eq('id', cocheraActualId);
        if (error) throw error;
      }
      const { error: ocuparError } = await client
        .from('cocheras')
        .update({ estado: 'ocupada' })
        .eq('id', dto.cocheraId);
      if (ocuparError) throw ocuparError;

      cambiosLinea.cochera_id = dto.cocheraId;
    }

    if (Object.keys(cambiosLinea).length > 0) {
      const { error: updError } = await client
        .from('reserva_habitacion')
        .update(cambiosLinea)
        .eq('id', estadia.reserva_habitacion.id);
      if (updError) throw updError;
    }

    if (dto.facturable !== undefined) {
      const { error: facturableError } = await client
        .from('estadias')
        .update({ facturable: dto.facturable })
        .eq('id', estadiaId);
      if (facturableError) throw facturableError;
    }

    if (diasDelta) {
      if (diasDelta > 0) {
        await this.insertarMovimiento(client, estadiaId, {
          tipo: 'alquiler',
          monto: tarifaFinal * diasDelta,
          notas: `Extensión de estadía: +${diasDelta} día(s)`,
          registradoPor: personalId,
        });
      } else {
        // Reducción de días (ej. error de digitación en el check-in, o se
        // adelantó la salida): se reversa con un 'ajuste' negativo por el
        // monto exacto de más que se había cobrado, en vez de tocar el
        // cargo de 'alquiler' original ya registrado (nunca se editan
        // movimientos ya posteados).
        await this.insertarMovimiento(client, estadiaId, {
          tipo: 'ajuste',
          monto: tarifaFinal * diasDelta,
          notas: `Corrección de estadía: ${diasDelta} día(s) (se cobraron de más)`,
          registradoPor: personalId,
        });
      }
    }

    // Los datos del vehículo son independientes de la cochera (se pueden
    // guardar placa/marca antes de que haya una cochera libre para asignar).
    if (dto.vehiculoMarca !== undefined || dto.vehiculoTipo !== undefined || dto.vehiculoPlaca !== undefined) {
      const vehiculoExistente = estadia.reserva_habitacion.vehiculos;
      const datosVehiculo = {
        marca: dto.vehiculoMarca ?? vehiculoExistente?.marca ?? null,
        tipo: dto.vehiculoTipo ?? vehiculoExistente?.tipo ?? null,
        placa: dto.vehiculoPlaca ?? vehiculoExistente?.placa ?? null,
      };
      if (vehiculoExistente) {
        const { error: vehError } = await client
          .from('vehiculos')
          .update(datosVehiculo)
          .eq('id', vehiculoExistente.id);
        if (vehError) throw vehError;
      } else {
        const { error: vehError } = await client
          .from('vehiculos')
          .insert({ reserva_habitacion_id: estadia.reserva_habitacion.id, ...datosVehiculo });
        if (vehError) throw vehError;
      }
    }

    // Solo si diasDelta insertó un movimiento arriba -- ver comentario en
    // insertarMovimiento().
    if (diasDelta) {
      await this.recalcularSaldo(client, estadiaId);
    }

    return this.obtenerDetalle(client, hotelId, estadiaId);
  }

  /**
   * Huéspedes que no avisan que se quedan más días: si ya pasaron más de 5
   * horas desde la salida programada de una estadía 'en_curso' (solo
   * pernocte; una reserva por horas no tiene sentido "extenderla un día"),
   * se asume que sigue ocupada y el sistema mismo extiende la salida un día
   * más y cobra la tarifa de ese día -- mismo mecanismo que "días
   * adicionales" en actualizar(), pero sin personal detrás (registrado_por
   * queda null) y con una nota que deja claro que fue automático, no que lo
   * pidió recepción.
   *
   * Solo aplica a una salida "de fábrica": hoy, exactamente a la hora de
   * checkout estándar del hotel (hoteles.hora_checkout). Si recepción ya
   * cambió esa hora (ej. un late checkout a las 15:00 porque el huésped
   * avisó que sale más tarde ese mismo día), NO se toca -- eso ya es una
   * decisión tomada por alguien, no un huésped que no avisó nada, y
   * seguir extendiéndola de todos modos deshacía la corrección sin que
   * nadie se diera cuenta. Un hotel en modo_24h no tiene una hora de
   * checkout fija que comparar (cada estadía calcula la suya según su
   * check-in), así que ahí se mantiene el criterio anterior: cualquier
   * salida vencida por el margen, sin importar la hora.
   *
   * No hay un cron real corriendo en el backend (Render free tier se
   * duerme); esto se dispara desde el frontend cada vez que se carga/
   * recarga el panel de Habitaciones, así que en la práctica corre cada vez
   * que alguien mira esa pantalla -- que es el uso normal de recepción.
   */
  async procesarSalidasVencidas(client: SupabaseClient, hotelId: string) {
    const hotel = await this.obtenerConfigHotel(client, hotelId);
    const margenMs = 5 * 60 * 60 * 1000;
    const limiteInstante = new Date(Date.now() - margenMs).toISOString();

    let query = client
      .from('reserva_habitacion')
      .select(
        `
        id, tarifa_dia, dias, fecha_hora_checkout_prevista, tipo_alquiler,
        reservas!inner(hotel_id),
        estadias!inner(id, estado_actual)
      `,
      )
      .eq('reservas.hotel_id', hotelId)
      .eq('estadias.estado_actual', 'en_curso')
      .eq('tipo_alquiler', 'pernocte')
      .lt('fecha_hora_checkout_prevista', limiteInstante);

    if (!hotel.modo_24h) {
      const [hh, mm] = hotel.hora_checkout.split(':').map(Number);
      const hoyAHoraCheckoutLima = comoRelojLima(new Date());
      hoyAHoraCheckoutLima.setUTCHours(hh, mm, 0, 0);
      const hoyAHoraCheckoutInstante = desdeRelojLima(hoyAHoraCheckoutLima).toISOString();
      query = query.eq('fecha_hora_checkout_prevista', hoyAHoraCheckoutInstante);
    }

    const { data: vencidas, error } = await query;
    if (error) throw error;

    const extendidas: string[] = [];
    for (const linea of (vencidas ?? []) as any[]) {
      const nuevoCheckout = new Date(
        new Date(linea.fecha_hora_checkout_prevista).getTime() + 24 * 60 * 60 * 1000,
      );

      const { error: updError } = await client
        .from('reserva_habitacion')
        .update({
          dias: Number(linea.dias) + 1,
          fecha_hora_checkout_prevista: nuevoCheckout.toISOString(),
        })
        .eq('id', linea.id);
      if (updError) throw updError;

      const estadiaId = linea.estadias.id;
      await this.insertarMovimiento(client, estadiaId, {
        tipo: 'alquiler',
        monto: Number(linea.tarifa_dia),
        notas: 'Extensión automática: no se registró checkout ni ampliación a la hora de salida programada (+1 día)',
      });
      await this.recalcularSaldo(client, estadiaId);

      extendidas.push(estadiaId);
    }

    return { extendidas: extendidas.length };
  }

  private async obtenerPrecioCosto(client: SupabaseClient, habitacionId: string): Promise<number> {
    const { data, error } = await client
      .from('habitaciones')
      .select('tipos_habitacion(precio_costo)')
      .eq('id', habitacionId)
      .maybeSingle();
    if (error) throw error;
    return Number((data as any)?.tipos_habitacion?.precio_costo ?? 0);
  }

  private async cargarEstadiaHotel(
    client: SupabaseClient,
    hotelId: string,
    estadiaId: string,
  ): Promise<EstadiaConReserva> {
    const { data, error } = await client
      .from('estadias')
      .select(
        `
        id, estado_actual, saldo, checkin_real, checkout_real, facturable,
        reserva_habitacion!inner(
          id, habitacion_id, subtotal, tarifa_dia, dias, nro_personas, incluye_desayuno, cochera_id, observaciones,
          fecha_hora_checkout_prevista,
          habitaciones(hab_numero, piso, tipo_id),
          reservas!inner(
            id, hotel_id, estado, huesped_id, origen, creado_por_agente,
            huespedes(nombres, apellidos, tipo_doc, nro_doc, telefono, correo, nacionalidad, origen, fecha_nacimiento, ruc, razon_social)
          ),
          vehiculos(id, marca, tipo, placa)
        )
      `,
      )
      .eq('id', estadiaId)
      .maybeSingle();

    if (error) throw error;
    const data_ = data as unknown as EstadiaConReserva | null;
    if (!data_ || data_.reserva_habitacion.reservas.hotel_id !== hotelId) {
      throw new NotFoundException('Estadía no encontrada en este hotel');
    }
    return data_;
  }

  private async insertarMovimiento(
    client: SupabaseClient,
    estadiaId: string,
    input: {
      tipo: TipoMovimientoCuenta;
      monto: number;
      metodoPago?: MetodoPago;
      productoId?: string;
      tipoDesayunoId?: string;
      pagadoAlMomento?: boolean;
      sesionTurnoId?: string;
      notas?: string;
      registradoPor?: string;
      monedaPago?: 'PEN' | 'USD';
      montoOriginal?: number;
      tipoCambioAplicado?: number;
    },
  ) {
    const { data: movimiento, error: movError } = await client
      .from('movimientos_cuenta')
      .insert({
        estadia_id: estadiaId,
        tipo: input.tipo,
        monto: input.monto,
        metodo_pago: input.metodoPago ?? null,
        producto_id: input.productoId ?? null,
        tipo_desayuno_id: input.tipoDesayunoId ?? null,
        pagado_al_momento: input.pagadoAlMomento ?? true,
        sesion_turno_id: input.sesionTurnoId ?? null,
        notas: input.notas ?? null,
        registrado_por: input.registradoPor ?? null,
        moneda_pago: input.monedaPago ?? null,
        monto_original: input.montoOriginal ?? null,
        tipo_cambio_aplicado: input.tipoCambioAplicado ?? null,
      })
      .select('id')
      .single();
    if (movError) throw movError;

    // A propósito SIN recalcularSaldo() acá: esta función se llama varias
    // veces seguidas dentro de la misma operación (ej. checkin() postea
    // alquiler + early + mascota + un anticipo por cada uno) -- hacerlo acá
    // significaba traer TODOS los movimientos de la estadía y actualizar
    // el saldo una vez por cada inserción, en vez de una sola vez al
    // final. Cada método que llama insertarMovimiento() es responsable de
    // llamar a recalcularSaldo() él mismo, una sola vez, después de la
    // última inserción (ver checkin(), registrarMovimiento(), etc.).
    return movimiento.id as string;
  }

  // Antes: un SELECT de todos los movimientos_cuenta + un UPDATE de
  // estadias.saldo, dos viajes separados a la base por cada llamada --
  // esta es la operación más repetida del sistema (corre en cada checkin,
  // checkout, pago, cargo), así que esos dos viajes se sentían en toda
  // acción de guardado. Movido a una función de Postgres
  // (recalcular_saldo_estadia(), ver sql/migracion_recalcular_saldo_rpc.sql)
  // que hace el mismo cálculo exacto en un solo viaje.
  private async recalcularSaldo(client: SupabaseClient, estadiaId: string) {
    const { error } = await client.rpc('recalcular_saldo_estadia', { p_estadia_id: estadiaId });
    if (error) throw error;
  }

  private async resolverHuesped(
    client: SupabaseClient,
    hotelId: string,
    dto: CheckinRapidoDto,
  ): Promise<string> {
    const { data: existente, error } = await client
      .from('huespedes')
      .select('id')
      .eq('hotel_id', hotelId)
      .eq('nro_doc', dto.nroDoc)
      .maybeSingle();
    if (error) throw error;
    if (existente) return existente.id;

    if (!dto.nombres || !dto.apellidos) {
      throw new BadRequestException(
        'El huésped no está registrado: nombres y apellidos son requeridos para crearlo',
      );
    }

    const { data: creado, error: insError } = await client
      .from('huespedes')
      .insert({
        hotel_id: hotelId,
        tipo_doc: dto.tipoDoc ?? 'dni',
        nro_doc: dto.nroDoc,
        nombres: dto.nombres,
        apellidos: dto.apellidos,
        telefono: dto.telefono ?? null,
        correo: dto.correo ?? null,
        nacionalidad: dto.nacionalidad ?? null,
        origen: dto.origen ?? null,
        fecha_nacimiento: dto.fechaNacimiento ?? null,
        ruc: dto.ruc ?? null,
        razon_social: dto.razonSocial ?? null,
      })
      .select('id')
      .single();
    if (insError) throw insError;
    return creado.id;
  }

  private async obtenerConfigHotel(client: SupabaseClient, hotelId: string): Promise<HotelHoras> {
    const { data, error } = await client
      .from('hoteles')
      .select('hora_checkin, hora_checkout, modo_24h')
      .eq('id', hotelId)
      .single();
    if (error) throw error;
    return data as HotelHoras;
  }

  private calcularCheckoutPrevisto(checkinDate: Date, dias: number, hotel: HotelHoras): Date {
    if (hotel.modo_24h) {
      return new Date(checkinDate.getTime() + dias * 24 * 60 * 60 * 1000);
    }
    const [hh, mm] = hotel.hora_checkout.split(':').map(Number);
    const salidaLima = comoRelojLima(checkinDate);
    salidaLima.setUTCDate(salidaLima.getUTCDate() + dias);
    salidaLima.setUTCHours(hh, mm, 0, 0);
    return desdeRelojLima(salidaLima);
  }

  private calcularCobroEarly(
    checkinDate: Date,
    tarifaDia: number,
    hotel: HotelHoras,
    cobroEarlyManual?: number,
  ): number {
    if (cobroEarlyManual !== undefined) return cobroEarlyManual;
    if (hotel.modo_24h) return 0;

    const [hh, mm] = hotel.hora_checkin.split(':').map(Number);
    const relojLima = comoRelojLima(checkinDate);
    const horaOficialLima = new Date(relojLima);
    horaOficialLima.setUTCHours(hh, mm, 0, 0);

    if (relojLima >= horaOficialLima) return 0;
    return tarifaDia * 0.5;
  }

  private async obtenerSesionAbierta(
    client: SupabaseClient,
    hotelId: string,
    personalId: string,
  ): Promise<string> {
    const { data: personalHotel, error: phError } = await client
      .from('personal_hotel')
      .select('id')
      .eq('personal_id', personalId)
      .eq('hotel_id', hotelId)
      .eq('activo', true)
      .maybeSingle();
    if (phError) throw phError;
    if (!personalHotel) {
      throw new ForbiddenException('No tienes una asignación activa en este hotel');
    }

    const { data: sesion, error: sesError } = await client
      .from('sesiones_turno')
      .select('id')
      .eq('personal_hotel_id', personalHotel.id)
      .eq('estado', 'abierta')
      .order('abierta_en', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (sesError) throw sesError;
    if (!sesion) {
      throw new BadRequestException(
        'No tienes una sesión de turno abierta en este hotel; ábrela antes de registrar cobros.',
      );
    }
    return sesion.id;
  }
}
