// Permiso POR USUARIO para emitir la Factura fiscal "sin productos o servicios" (adelanto) - 2-dic-2026.
// Pedido del cliente: en principio solo OMAR y GABRIELA. Va como flag en usuarios (y no como lista fija en el
// código) para que sumar/quitar a alguien sea un UPDATE, sin deploy. Lo valida el backend leyendo la base en cada
// emisión (ver ValidarPermisoSinProductos en ventasAdelantos.ts); el front solo oculta el check.
// Alcance: solo la Factura de adelanto. La NC X sin productos NO queda restringida.
//
// Se habilita por login (usuarios.usuario, sin distinguir mayúsculas). Si alguno de los usuarios no existe en la
// base (ej. una base de pruebas) la migración NO falla: lo informa por consola y sigue.
// Idempotente. down: quita la columna.

const COLUMNA = 'permiteFacturaSinProductos';
const USUARIOS_HABILITADOS = ['OMAR', 'GABRIELA'];

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('usuarios', COLUMNA))) {
    await knex.schema.alterTable('usuarios', (t) => {
      t.tinyint(COLUMNA).notNullable().defaultTo(0);
    });
  }

  await knex.raw(
    `UPDATE usuarios SET ${COLUMNA} = 1 WHERE UPPER(TRIM(usuario)) IN (${USUARIOS_HABILITADOS.map(() => '?').join(', ')})`,
    USUARIOS_HABILITADOS
  );

  const [filas] = await knex.raw(`SELECT id, usuario, nombre FROM usuarios WHERE ${COLUMNA} = 1`);
  console.log(`[${COLUMNA}] usuarios habilitados:`, filas.map((f) => `${f.id}:${f.usuario}`).join(', ') || '(ninguno)');

  const encontrados = filas.map((f) => String(f.usuario).trim().toUpperCase());
  const faltantes = USUARIOS_HABILITADOS.filter((u) => !encontrados.includes(u));
  if (faltantes.length > 0) {
    console.warn(`[${COLUMNA}] ATENCIÓN: no se encontraron los usuarios ${faltantes.join(', ')}. Habilitalos a mano con UPDATE.`);
  }
};

exports.down = async function (knex) {
  if (await knex.schema.hasColumn('usuarios', COLUMNA)) {
    await knex.schema.alterTable('usuarios', (t) => {
      t.dropColumn(COLUMNA);
    });
  }
};
