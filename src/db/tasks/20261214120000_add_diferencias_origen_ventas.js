// Registro de diferencias de la Nota de Empaque respecto de su origen (dic-2026).
//
// Una NE armada desde un Pedido o un Presupuesto puede modificarse (antes, desde un Pedido era
// copia fiel y el backend rechazaba cualquier cambio de items). Para no perder la trazabilidad
// se persiste, en la propia NE, si difiere de su origen y en que:
//
//  - modificadaRespectoOrigen: 1 si la NE tiene items/cantidades/talles/servicios distintos a los
//    de su Pedido/Presupuesto al momento del ultimo guardado; 0 si coincide o no aplica.
//  - diferenciasOrigen: JSON con el detalle (origen, agregados, quitados, cambiados). NULL si
//    coincide o no aplica. Es una foto fija: si despues editan o dan de baja el origen, el
//    registro NO se mueve. El precio no cuenta como diferencia.
//
// Se recalcula en cada guardado de la NE (si vuelve a coincidir con el origen, 0/NULL). Sin
// backfill: las NE anteriores quedan en 0/NULL (no se puede reconstruir de forma honesta, mismo
// criterio que la migracion de auditoria 20261009120000). Solo se completa para Notas de Empaque.

exports.up = function (knex) {
  return knex.raw(`
    ALTER TABLE ventas
      ADD COLUMN modificadaRespectoOrigen TINYINT(1) NOT NULL DEFAULT 0
        COMMENT 'Nota de Empaque: 1 si difiere de su Pedido/Presupuesto de origen en el ultimo guardado',
      ADD COLUMN diferenciasOrigen MEDIUMTEXT NULL DEFAULT NULL
        COMMENT 'Nota de Empaque: JSON con el detalle de diferencias contra el origen; NULL si coincide o no aplica'
  `);
};

exports.down = function (knex) {
  return knex.raw(`
    ALTER TABLE ventas
      DROP COLUMN diferenciasOrigen,
      DROP COLUMN modificadaRespectoOrigen
  `);
};
