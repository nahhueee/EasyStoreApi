// Obsequio y Devolución de obsequio - Fase 2 (2-dic-2026).
// Ver HANDOFF-obsequio-y-restriccion-esc.md y PLAN-obsequio-F2-emision.md.
//
// Dos procesos nuevos en `procesos_venta`, con tipo 'obsequio' (NO 'factura') para que el selector
// de procesos de Facturación (ObtenerProcesosVenta('factura')) siga limpio:
//   10 = OBSEQUIO               (descuenta stock como una ESC, a cualquier cliente, sin deuda)
//   11 = DEVOLUCION DE OBSEQUIO (reversión parcial contra un obsequio puntual; se usa desde la F3)
//
// `procesos_venta.id` NO es auto-incremental, por eso el id va explícito. Idempotente: guard NOT EXISTS.
// Sin efecto mientras no existan ventas 10/11: no están en PROCESOS_CON_SALDO, así que saldos, Fondos
// y estadísticas las dejan afuera solos.

exports.up = async function (knex) {
  const procesos = [
    [10, 'OBSEQUIO', 'obsequio', 'OBS'],
    [11, 'DEVOLUCION DE OBSEQUIO', 'obsequio', 'DEV OBS'],
  ];
  for (const [id, descripcion, tipo, abrev] of procesos) {
    await knex.raw(
      `INSERT INTO procesos_venta (id, descripcion, tipo, abrev)
       SELECT ?, ?, ?, ? FROM DUAL
       WHERE NOT EXISTS (SELECT 1 FROM procesos_venta WHERE id = ?)`,
      [id, descripcion, tipo, abrev, id]
    );
  }
};

exports.down = async function (knex) {
  // No se revierte si ya hay obsequios emitidos: borrar el proceso los dejaría huérfanos.
  const [[{ n }]] = await knex.raw('SELECT COUNT(*) AS n FROM ventas WHERE idProceso IN (10, 11)');
  if (Number(n) > 0) {
    throw new Error('Hay ventas con idProceso 10/11 (Obsequio / Devolucion de obsequio): no se puede revertir.');
  }
  await knex.raw('DELETE FROM procesos_venta WHERE id IN (10, 11)');
};
