import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';

// 'mascota' es el cargo automático por día que ya trae la reserva
// (con_mascota/cobro_mascota, precio_mascota * días -- ver
// EstadiasService.checkin) y no se registra a mano desde este DTO.
// 'cargo_mascota' es un concepto aparte: un cobro puntual (ej. una mascota
// no declarada al reservar) que recepción registra durante la estadía,
// pagable al momento igual que consumo_bazar/desayuno -- ver
// migracion_cargo_mascota.sql.
// 'pax' es un cargo libre por persona adicional: el recepcionista pone el
// monto a mano, sin catálogo -- mismo comportamiento que 'cochera' (queda
// como deuda pendiente de la estadía, no genera su propio ingreso de caja).
export type TipoMovimientoCuenta =
  | 'alquiler'
  | 'consumo_bazar'
  | 'pago'
  | 'early'
  | 'late'
  | 'ajuste'
  | 'cochera'
  | 'desayuno'
  | 'mascota'
  | 'cargo_mascota'
  | 'pax';

export type MetodoPago = 'efectivo' | 'transferencia' | 'yape' | 'tarjeta';

export class RegistrarMovimientoDto {
  @IsEnum([
    'alquiler',
    'consumo_bazar',
    'pago',
    'early',
    'late',
    'ajuste',
    'cochera',
    'desayuno',
    'mascota',
    'cargo_mascota',
    'pax',
  ])
  tipo: TipoMovimientoCuenta;

  // Siempre se ingresa como valor positivo (salvo 'ajuste', que puede ser
  // negativo para corregir); el servicio decide el signo real según tipo:
  // 'pago' se guarda en negativo (abono), el resto en positivo (cargo).
  @IsNumber()
  monto: number;

  @IsOptional()
  @IsEnum(['efectivo', 'transferencia', 'yape', 'tarjeta'])
  metodoPago?: MetodoPago;

  @IsOptional()
  @IsUUID()
  productoId?: string;

  @IsOptional()
  @IsUUID()
  tipoDesayunoId?: string;

  @IsOptional()
  @IsBoolean()
  pagadoAlMomento?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  cantidad?: number;

  @IsOptional()
  @IsString()
  notas?: string;

  // Solo aplica a tipo='pago': si el huésped paga en dólares, el monto de
  // arriba se interpreta en USD y se convierte a soles con el tipo de
  // cambio (compra) vigente antes de guardarse -- el saldo y la caja
  // siempre quedan en soles. Por defecto 'PEN' (sin conversión).
  @IsOptional()
  @IsEnum(['PEN', 'USD'])
  moneda?: 'PEN' | 'USD';
}
