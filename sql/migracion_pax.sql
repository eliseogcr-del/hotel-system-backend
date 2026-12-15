-- Nuevo tipo 'pax' en el libro de movimientos_cuenta: cargo libre por
-- persona adicional que recepción registra a mano desde EstadiaDetalle.tsx
-- (botón "Registrar movimiento"), con el monto que decida el recepcionista
-- -- mismo comportamiento que 'cochera' ya tiene (se suma como deuda
-- pendiente de la estadía, no genera su propio ingreso de caja).
alter table movimientos_cuenta drop constraint if exists movimientos_cuenta_tipo_check;
alter table movimientos_cuenta add constraint movimientos_cuenta_tipo_check
    check (tipo in ('alquiler','consumo_bazar','pago','early','late','ajuste','cochera','desayuno','mascota','cargo_mascota','pax'));
