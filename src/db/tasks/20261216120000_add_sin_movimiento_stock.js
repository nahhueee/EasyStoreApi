// Factura fiscal "sin movimiento de stock" (dic-2026).
//
// Pedido del cliente: poder facturar como una venta normal con productos reales pero sin tocar el stock
// (clientes que normalmente piden cotización y a veces necesitan factura fiscal para justificar una
// transferencia; después se anula con una NC). Se persiste en la propia venta para que:
//  - la NC y cualquier otro movimiento posterior sepan que ESA factura nunca descontó stock (la NC no lo devuelve),
//  - quede auditable en listados y reportes.
//
// Permiso POR USUARIO (flag en usuarios, no lista fija en código): en principio OMAR y GABRIELA. Se valida en el
// backend leyendo la base en cada emisión (ver ventasSinStock.ts). Columna aparte de permiteFacturaSinProductos
// para poder habilitar a alguien en una función y no en la otra.
//
// Idempotente. Si algún usuario no existe en la base (ej. base de pruebas) NO falla: lo informa y sigue.
// Sin backfill: toda venta anterior queda en 0 (movió stock como siempre). down: quita las columnas.

const USUARIOS_HABILITADOS = ['OMAR', 'GABRIELA'];

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('ventas', 'sinMovimientoStock'))) {
    await knex.raw(`
      ALTER TABLE ventas
        ADD COLUMN sinMovimientoStock TINYINT(1) NOT NULL DEFAULT 0
          COMMENT 'Factura fiscal emitida sin descontar stock (dic-2026); su NC tampoco devuelve stock'
    `);
  }

  if (!(await knex.schema.hasColumn('usuarios', 'permiteFacturaSinStock'))) {
    await knex.schema.alterTable('usuarios', (t) => {
      t.tinyint('permiteFacturaSinStock').notNullable().defaultTo(0);
    });
  }

  await knex.raw(
    `UPDATE usuarios SET permiteFacturaSinStock = 1 WHERE UPPER(TRIM(usuario)) IN (${USUARIOS_HABILITADOS.map(() => '?').join(', ')})`,
    USUARIOS_HABILITADOS
  );

  const [filas] = await knex.raw('SELECT id, usuario FROM usuarios WHERE permiteFacturaSinStock = 1');
  console.log('[permiteFacturaSinStock] usuarios habilitados:', filas.map((f) => `${f.id}:${f.usuario}`).join(', ') || '(ninguno)');

  const encontrados = filas.map((f) => String(f.usuario).trim().toUpperCase());
  const faltantes = USUARIOS_HABILITADOS.filter((u) => !encontrados.includes(u));
  if (faltantes.length > 0) {
    console.warn(`[permiteFacturaSinStock] ATENCIÓN: no se encontraron los usuarios ${faltantes.join(', ')}. Habilitalos a mano con UPDATE.`);
  }
};

exports.down = async function (knex) {
  if (await knex.schema.hasColumn('usuarios', 'permiteFacturaSinStock')) {
    await knex.schema.alterTable('usuarios', (t) => t.dropColumn('permiteFacturaSinStock'));
  }
  if (await knex.schema.hasColumn('ventas', 'sinMovimientoStock')) {
    await knex.schema.alterTable('ventas', (t) => t.dropColumn('sinMovimientoStock'));
  }
};
