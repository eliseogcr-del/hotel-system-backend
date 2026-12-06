import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import { CrearTareaHkDto } from './dto/crear-tarea-hk.dto';
import { AsignarTareaHkDto } from './dto/asignar-tarea-hk.dto';
import { ActualizarNotasTareaHkDto } from './dto/actualizar-notas-tarea-hk.dto';
import { ListarTareasHkQueryDto } from './dto/listar-tareas-hk-query.dto';
import { MarcarSinMantenimientoDto } from './dto/marcar-sin-mantenimiento.dto';

// Perú (America/Lima) es UTC-5 todo el año -- mismo criterio que en
// estadias.service.ts para no comparar contra medianoche UTC por error.
const PERU_UTC_OFFSET_MS = 5 * 60 * 60 * 1000;

function desdeRelojLima(relojLima: Date): Date {
  return new Date(relojLima.getTime() + PERU_UTC_OFFSET_MS);
}

// Convierte una fecha 'YYYY-MM-DD' (hora Lima) al instante UTC real de esa
// medianoche en Lima.
function fechaLimaAInstante(fechaYMD: string): Date {
  const [anio, mes, dia] = fechaYMD.split('-').map(Number);
  const relojLima = new Date(Date.UTC(anio, mes - 1, dia, 0, 0, 0, 0));
  return desdeRelojLima(relojLima);
}

// Instante UTC real de la medianoche de "hoy" en hora Lima -- para comparar
// contra created_at y decidir qué tareas quedaron atrás.
function inicioDeHoyLima(): Date {
  const relojLimaAhora = comoRelojLima(new Date());
  const soloFecha = new Date(
    Date.UTC(relojLimaAhora.getUTCFullYear(), relojLimaAhora.getUTCMonth(), relojLimaAhora.getUTCDate()),
  );
  return desdeRelojLima(soloFecha);
}

function comoRelojLima(fecha: Date): Date {
  return new Date(fecha.getTime() - PERU_UTC_OFFSET_MS);
}

interface TareaHk {
  id: string;
  hotel_id: string;
  habitacion_id: string;
  tipo: 'limpieza' | 'mantenimiento';
  estado: 'planificado' | 'en_proceso' | 'terminado';
  con_huesped_dentro: boolean;
  asignado_a: string | null;
  notas: string | null;
}

@Injectable()
export class TareasHkService {
  async crear(
    client: SupabaseClient,
    hotelId: string,
    dto: CrearTareaHkDto,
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

    // "Con huésped dentro" existe para que, al terminar la tarea, la
    // habitación se quede 'ocupada' en vez de pasar a 'disponible' (ver
    // terminar() más abajo) -- solo tiene sentido si de verdad hay un
    // huésped ahí en este momento. Si se permite marcarlo con la
    // habitación libre, la tarea la deja 'ocupada' sin ningún huésped real
    // al terminar (bug real detectado en producción, habitación 202).
    if (dto.conHuespedDentro && hab.estado !== 'ocupada') {
      throw new BadRequestException(
        `No se puede marcar "con huésped dentro": la habitación está en estado '${hab.estado}', no 'ocupada'.`,
      );
    }

    // Evita el duplicado real que se dio en producción con la habitación
    // 203: un doble clic (o dos personas a la vez) en el checkbox
    // "Planificada" de Mantenimientos y Limpiezas creaba dos tareas de
    // mantenimiento activas para la misma habitación -- la tabla la
    // mostraba dos veces y terminar una sola dejaba la otra colgada. Mismo
    // criterio que ya usa marcarSinMantenimiento(). Se acota por tipo: sí
    // se permite tener a la vez una de limpieza y otra de mantenimiento
    // para la misma habitación (caso legítimo desde Tareas HK).
    const { data: tareaActiva, error: activaError } = await client
      .from('tareas_hk')
      .select('id')
      .eq('hotel_id', hotelId)
      .eq('habitacion_id', dto.habitacionId)
      .eq('tipo', dto.tipo)
      .in('estado', ['planificado', 'en_proceso'])
      .limit(1)
      .maybeSingle();
    if (activaError) throw activaError;
    if (tareaActiva) {
      throw new BadRequestException(
        `Ya hay una tarea de '${dto.tipo}' activa para esta habitación -- termínala o cancélala antes de crear otra.`,
      );
    }

    const { data, error } = await client
      .from('tareas_hk')
      .insert({
        hotel_id: hotelId,
        habitacion_id: dto.habitacionId,
        tipo: dto.tipo,
        prioridad: dto.prioridad ?? 100,
        con_huesped_dentro: dto.conHuespedDentro ?? false,
        asignado_a: dto.asignadoA ?? null,
        definido_por: personalId,
        estado: 'planificado',
      })
      .select('*, habitaciones(hab_numero, piso)')
      .single();
    if (error) throw error;
    return data;
  }

  /**
   * Recepción confirma, para una habitación ocupada, que hoy no necesita
   * mantenimiento -- ver la sección "Mantenimientos y Limpiezas" de
   * Habitaciones.tsx, que lista todas las ocupadas (tengan tarea o no)
   * para que alguien las revise una por una. Deja un registro 'terminado'
   * sin pasar por iniciar()/terminar(): no toca el estado de la
   * habitación (sigue 'ocupada') ni agrega nada a las notas del huésped,
   * a diferencia de un mantenimiento real ya hecho. Se identifica en el
   * frontend por la combinación tipo='mantenimiento' + estado='terminado'
   * + con_huesped_dentro=false, algo que el flujo normal (crear + iniciar
   * + terminar) no puede producir mientras la habitación sigue 'ocupada'
   * (iniciar() saca la habitación de 'ocupada' apenas con_huesped_dentro
   * es false). Como queda fechado a hoy (created_at/finalizado_en), mañana
   * la habitación vuelve a pedir la validación de nuevo -- no hay
   * columna ni estado nuevo, es la misma tabla de siempre.
   */
  async marcarSinMantenimiento(
    client: SupabaseClient,
    hotelId: string,
    dto: MarcarSinMantenimientoDto,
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
    if (hab.estado !== 'ocupada') {
      throw new BadRequestException(
        `Solo se puede marcar "no necesita mantenimiento" en una habitación ocupada (está en '${hab.estado}')`,
      );
    }

    const { data: tareaActiva, error: tareaError } = await client
      .from('tareas_hk')
      .select('id')
      .eq('hotel_id', hotelId)
      .eq('habitacion_id', dto.habitacionId)
      .in('estado', ['planificado', 'en_proceso'])
      .limit(1)
      .maybeSingle();
    if (tareaError) throw tareaError;
    if (tareaActiva) {
      throw new BadRequestException('Ya hay una tarea de mantenimiento activa para esta habitación');
    }

    const ahora = new Date().toISOString();
    const { data, error } = await client
      .from('tareas_hk')
      .insert({
        hotel_id: hotelId,
        habitacion_id: dto.habitacionId,
        tipo: 'mantenimiento',
        con_huesped_dentro: false,
        estado: 'terminado',
        definido_por: personalId,
        finalizado_en: ahora,
        notas: 'No necesita mantenimiento (marcado por recepción)',
      })
      .select('*, habitaciones(hab_numero, piso, tipos_habitacion(nombre))')
      .single();
    if (error) throw error;
    return data;
  }

  async listar(client: SupabaseClient, hotelId: string, filtros: ListarTareasHkQueryDto) {
    await this.rolloverPlanificadasVencidas(client, hotelId);

    let query = client
      .from('tareas_hk')
      .select('*, habitaciones(hab_numero, piso, tipos_habitacion(nombre))')
      .eq('hotel_id', hotelId)
      .order('prioridad', { ascending: true })
      .order('created_at', { ascending: true });

    if (filtros.estado) query = query.eq('estado', filtros.estado);
    if (filtros.tipo) query = query.eq('tipo', filtros.tipo);
    if (filtros.habitacionId) query = query.eq('habitacion_id', filtros.habitacionId);
    if (filtros.fecha) {
      const desde = fechaLimaAInstante(filtros.fecha);
      const hasta = new Date(desde.getTime() + 24 * 60 * 60 * 1000);
      query = query.gte('created_at', desde.toISOString()).lt('created_at', hasta.toISOString());
    }

    const { data, error } = await query;
    if (error) throw error;
    return data;
  }

  async obtenerDetalle(client: SupabaseClient, hotelId: string, tareaId: string) {
    const { data, error } = await client
      .from('tareas_hk')
      .select('*, habitaciones(hab_numero, piso)')
      .eq('id', tareaId)
      .eq('hotel_id', hotelId)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw new NotFoundException('Tarea de HK no encontrada en este hotel');
    return data;
  }

  /**
   * Inicia la tarea (el HK la toma desde su celular). Si nadie la tenía
   * asignada, queda auto-asignada a quien la inicia. Si es 'mantenimiento'
   * SIN huésped dentro, la habitación pasa a ese estado ahora. Con huésped
   * dentro el huésped sigue físicamente en el cuarto, así que la
   * habitación se queda 'ocupada' (rojo) todo el tiempo que dure la
   * tarea -- el frontend usa tareaHkEnProceso para mostrar "en proceso de
   * mantenimiento" sin cambiar el color. Ver CLAUDE.md 3.2.
   */
  async iniciar(client: SupabaseClient, hotelId: string, tareaId: string, personalId: string) {
    const tarea = await this.cargarTareaHotel(client, hotelId, tareaId);
    if (tarea.estado !== 'planificado') {
      throw new BadRequestException(`No se puede iniciar: la tarea está en estado '${tarea.estado}'`);
    }

    const { error: updError } = await client
      .from('tareas_hk')
      .update({
        estado: 'en_proceso',
        iniciado_en: new Date().toISOString(),
        asignado_a: tarea.asignado_a ?? personalId,
        // Si HK ya había dejado una nota propia (ej. "faltan toallas")
        // antes de arrancar, no se pisa con el mensaje automático -- esa
        // nota es más útil para recepción que "Empezó la limpieza".
        notas: tarea.notas || (tarea.tipo === 'limpieza' ? 'Empezó la limpieza' : null),
      })
      .eq('id', tareaId);
    if (updError) throw updError;

    if (tarea.tipo === 'mantenimiento' && !tarea.con_huesped_dentro) {
      const { error: habError } = await client
        .from('habitaciones')
        .update({ estado: 'mantenimiento' })
        .eq('id', tarea.habitacion_id);
      if (habError) throw habError;
    }

    return this.obtenerDetalle(client, hotelId, tareaId);
  }

  /**
   * Termina la tarea. La habitación queda 'disponible', salvo mantenimiento
   * con huésped dentro Y que ese huésped siga de verdad hospedado ahora
   * mismo: en ese caso vuelve a 'ocupada'. Se desmarca
   * mantenimiento_planificado (el checkbox que ve recepción en
   * Habitaciones) porque ya se atendió. Si el huésped sigue dentro, se
   * agrega una nota a su registro para que recepción vea que se hizo el
   * mantenimiento. tareas_hk.notas se limpia siempre (el mensaje de "en
   * proceso" ya no aplica).
   *
   * con_huesped_dentro se fija al CREAR la tarea (exige habitacion.estado
   * === 'ocupada' en ese momento, ver crear()) -- pero la tarea puede
   * quedar pendiente varios días sin que nadie la inicie/termine (el
   * arrastre diario de rolloverPlanificadasVencidas existe justo para que
   * no se pierda de vista en ese caso), y el huésped que justificaba ese
   * flag puede haber hecho check-out mientras tanto. Caso real: hab. 304,
   * 28/11/2026 -- dos tareas de mantenimiento con_huesped_dentro=true
   * quedaron pendientes desde antes del check-out; el check-out real pasó
   * la habitación por limpieza -> disponible correctamente, pero al cerrar
   * esas tareas viejas después, forzar 'ocupada' solo por el flag
   * (desactualizado) la dejó "pegada" en ocupada sin ningún huésped real.
   * Por eso se vuelve a comprobar el estado ACTUAL (¿sigue habiendo una
   * estadía en_curso en esta habitación?) antes de decidir, en vez de
   * confiar ciegamente en el flag.
   */
  async terminar(client: SupabaseClient, hotelId: string, tareaId: string) {
    const tarea = await this.cargarTareaHotel(client, hotelId, tareaId);
    if (tarea.estado !== 'en_proceso') {
      throw new BadRequestException(`No se puede terminar: la tarea está en estado '${tarea.estado}'`);
    }

    const { error: updError } = await client
      .from('tareas_hk')
      .update({ estado: 'terminado', finalizado_en: new Date().toISOString(), notas: null })
      .eq('id', tareaId);
    if (updError) throw updError;

    let huespedSigueDentro = false;
    if (tarea.tipo === 'mantenimiento' && tarea.con_huesped_dentro) {
      const { data: estadiaActiva, error: estadiaError } = await client
        .from('reserva_habitacion')
        .select('id, estadias!inner(estado_actual)')
        .eq('habitacion_id', tarea.habitacion_id)
        .eq('estadias.estado_actual', 'en_curso')
        .maybeSingle();
      if (estadiaError) throw estadiaError;
      huespedSigueDentro = !!estadiaActiva;
    }

    const nuevoEstadoHabitacion = huespedSigueDentro ? 'ocupada' : 'disponible';

    const cambiosHabitacion: Record<string, unknown> = { estado: nuevoEstadoHabitacion };
    if (tarea.tipo === 'mantenimiento') {
      cambiosHabitacion.mantenimiento_planificado = false;
    }

    const { error: habError } = await client
      .from('habitaciones')
      .update(cambiosHabitacion)
      .eq('id', tarea.habitacion_id);
    if (habError) throw habError;

    if (huespedSigueDentro) {
      await this.agregarNotaMantenimiento(client, tarea.habitacion_id);
    }

    return this.obtenerDetalle(client, hotelId, tareaId);
  }

  /**
   * Agrega "se realizó el mantenimiento" a las notas del huésped activo
   * (reserva_habitacion.observaciones, la misma columna que edita
   * recepción desde Habitaciones) sin borrar lo que ya tenía escrito.
   */
  private async agregarNotaMantenimiento(client: SupabaseClient, habitacionId: string) {
    const { data: rh, error } = await client
      .from('reserva_habitacion')
      .select('id, observaciones, estadias!inner(estado_actual)')
      .eq('habitacion_id', habitacionId)
      .eq('estadias.estado_actual', 'en_curso')
      .maybeSingle();
    if (error) throw error;
    if (!rh) return;

    const notaNueva = 'Se realizó el mantenimiento.';
    const observaciones = rh.observaciones ? `${rh.observaciones} | ${notaNueva}` : notaNueva;

    const { error: updError } = await client
      .from('reserva_habitacion')
      .update({ observaciones })
      .eq('id', rh.id);
    if (updError) throw updError;
  }

  // Nota libre que HK deja sobre la tarea (ej. "faltan toallas") -- se
  // muestra en la columna Notas de Habitaciones mientras la habitación no
  // tiene huésped activo (ver HabitacionesService.listarConEstado()), para
  // que recepción la vea sin tener que entrar a Tareas HK. Se sobreescribe
  // el mensaje automático de iniciar() ("Empezó la limpieza") si HK escribe
  // algo -- mismo criterio simple que ya usa el resto de las notas del
  // sistema (habitaciones/:id/notas, estadias/:id/notas), sin restringir
  // por estado de la tarea.
  async actualizarNotas(
    client: SupabaseClient,
    hotelId: string,
    tareaId: string,
    dto: ActualizarNotasTareaHkDto,
  ) {
    await this.cargarTareaHotel(client, hotelId, tareaId);

    // .trim() antes de decidir si está "vacío" -- mismo motivo que
    // HabitacionesService.actualizarNotas(): un " " suelto queda
    // "verdadero" para `notas || '+ nota'` en NotasCelda (Habitaciones.tsx)
    // y la celda se ve en blanco en vez de mostrar "+ nota".
    const { error } = await client
      .from('tareas_hk')
      .update({ notas: dto.notas?.trim() || null })
      .eq('id', tareaId);
    if (error) throw error;

    return this.obtenerDetalle(client, hotelId, tareaId);
  }

  async asignar(client: SupabaseClient, hotelId: string, tareaId: string, dto: AsignarTareaHkDto) {
    await this.cargarTareaHotel(client, hotelId, tareaId);

    const { error } = await client
      .from('tareas_hk')
      .update({ asignado_a: dto.asignadoA })
      .eq('id', tareaId);
    if (error) throw error;

    return this.obtenerDetalle(client, hotelId, tareaId);
  }

  /**
   * Cancela una tarea que todavía no empezó. Si ya está en_proceso o
   * terminado no se puede borrar (el HK ya la tomó o ya la hizo); hay que
   * dejar el registro histórico.
   *
   * Excepción: el marcador de "no necesita mantenimiento" (ver
   * marcarSinMantenimiento()) también se puede borrar aunque quede
   * 'terminado' -- a diferencia de una tarea real, nunca tocó el estado de
   * la habitación ni las notas del huésped, así que borrarlo no deja nada a
   * medias. Es el "desmarcar" para cuando recepción se equivocó de
   * casillero (ver Habitaciones.tsx, sección Mantenimientos y Limpiezas).
   */
  async eliminar(client: SupabaseClient, hotelId: string, tareaId: string) {
    const tarea = await this.cargarTareaHotel(client, hotelId, tareaId);
    const esMarcadorSinNecesidad =
      tarea.tipo === 'mantenimiento' && tarea.estado === 'terminado' && !tarea.con_huesped_dentro;
    if (tarea.estado !== 'planificado' && !esMarcadorSinNecesidad) {
      throw new BadRequestException(
        `No se puede cancelar: la tarea ya está en estado '${tarea.estado}'`,
      );
    }

    const { error } = await client.from('tareas_hk').delete().eq('id', tareaId);
    if (error) throw error;
    return { eliminado: true };
  }

  /**
   * Una tarea 'planificado' o 'en_proceso' que quedó pendiente de días
   * anteriores (nadie la inició, o HK la empezó y nunca la cerró) no debe
   * perderse en el filtro de fecha del frontend, que por defecto muestra
   * solo las de hoy -- se "arrastra" al día actual (created_at, el mismo
   * campo que usa el filtro de fecha) para que quien entre a Tareas HK (o
   * a Mantenimientos y Limpiezas en Habitaciones.tsx) siempre vea todo lo
   * pendiente junto. Solo 'terminado' queda afuera: ese sí es un registro
   * cerrado de lo que ya pasó ese día, no algo por hacer.
   *
   * Caso real que motivó incluir 'en_proceso' acá (antes solo cubría
   * 'planificado'): una tarea de mantenimiento en_proceso de un día
   * anterior quedaba invisible en el filtro de hoy -- el checkbox
   * "Planificada" se veía libre, pero crear() sí la encontraba (esa
   * validación de duplicado no filtra por fecha) y rechazaba la nueva
   * tarea con "ya hay una tarea activa", sin que recepción supiera dónde
   * estaba la que ya existía (hab. 504).
   */
  private async rolloverPlanificadasVencidas(client: SupabaseClient, hotelId: string) {
    const { error } = await client
      .from('tareas_hk')
      .update({ created_at: new Date().toISOString() })
      .eq('hotel_id', hotelId)
      .in('estado', ['planificado', 'en_proceso'])
      .lt('created_at', inicioDeHoyLima().toISOString());
    if (error) throw error;
  }

  private async cargarTareaHotel(
    client: SupabaseClient,
    hotelId: string,
    tareaId: string,
  ): Promise<TareaHk> {
    const { data, error } = await client
      .from('tareas_hk')
      .select('id, hotel_id, habitacion_id, tipo, estado, con_huesped_dentro, asignado_a, notas')
      .eq('id', tareaId)
      .eq('hotel_id', hotelId)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw new NotFoundException('Tarea de HK no encontrada en este hotel');
    return data as TareaHk;
  }
}
