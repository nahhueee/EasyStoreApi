// Baja lógica + descripción única para Color y Material (F3 de HANDOFF-abm-catalogos-y-motivos.md, 11-dic-2026).
//
//  - fechaBaja/usuarioBaja: baja lógica (nunca DELETE físico). Un color/material dado de baja deja de ofrecerse
//    para cargas nuevas, pero los productos que ya lo usan lo conservan (referencian por id; el id del color
//    además forma parte del código de barras, por eso JAMÁS se reasigna ni se borra).
//  - UNIQUE sobre descripcion: la collation no distingue mayúsculas ni espacios al borde.
//
// Duplicados (decisión de Nahu: renombrar, no abortar): de cada grupo repetido se conserva la fila de menor id
// con su nombre y las demás se renombran a "<descripción> (DUPLICADA <id>)". Si la fila renombrada no tiene
// productos, además se da de baja (usuarioBaja = 'MIGRACION'); si tiene productos queda activa y renombrada,
// para que alguien la revise a mano. Cada renombre se informa por consola.
//
// Idempotente: se puede volver a correr (agrega solo lo que falta).
// down: quita los UNIQUE y las columnas de baja. NO revierte los renombres (no hay forma segura de distinguirlos).

const TABLAS = [
  { tabla: 'colores', columnaProducto: 'idColor' },
  { tabla: 'materiales', columnaProducto: 'idMaterial' },
];
const USUARIO_MIGRACION = 'MIGRACION';

const nombreIndice = (tabla) => `uq_${tabla}_descripcion`;

async function columnaExiste(knex, tabla, columna) {
  return knex.schema.hasColumn(tabla, columna);
}

async function indiceExiste(knex, tabla, indice) {
  const [filas] = await knex.raw(
    `SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [tabla, indice]
  );
  return filas.length > 0;
}

async function largoDescripcion(knex, tabla) {
  const [filas] = await knex.raw(
    `SELECT CHARACTER_MAXIMUM_LENGTH AS largo FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'descripcion'`,
    [tabla]
  );
  return Number(filas[0].largo);
}

// Filas que repiten descripción con otra de menor id (sin distinguir mayúsculas ni espacios al borde).
async function filasDuplicadas(knex, tabla) {
  const [filas] = await knex.raw(
    `SELECT t.id, t.descripcion FROM ?? t
     WHERE t.descripcion IS NOT NULL
       AND EXISTS (SELECT 1 FROM ?? o WHERE o.id < t.id AND UPPER(TRIM(o.descripcion)) = UPPER(TRIM(t.descripcion)))
     ORDER BY t.id`,
    [tabla, tabla]
  );
  return filas;
}

exports.up = async function (knex) {
  // 1) Columnas de baja lógica
  for (const { tabla } of TABLAS) {
    if (!(await columnaExiste(knex, tabla, 'fechaBaja'))) {
      await knex.raw('ALTER TABLE ?? ADD COLUMN fechaBaja DATETIME NULL', [tabla]);
    }
    if (!(await columnaExiste(knex, tabla, 'usuarioBaja'))) {
      await knex.raw('ALTER TABLE ?? ADD COLUMN usuarioBaja VARCHAR(15) NULL', [tabla]);
    }
  }

  // 2) Duplicados: renombrar (y dar de baja si no tienen productos) antes de crear el UNIQUE
  for (const { tabla, columnaProducto } of TABLAS) {
    const largo = await largoDescripcion(knex, tabla);

    for (const fila of await filasDuplicadas(knex, tabla)) {
      const sufijo = ` (DUPLICADA ${fila.id})`;
      const base = String(fila.descripcion).trim().slice(0, Math.max(largo - sufijo.length, 1));
      const nuevaDescripcion = base + sufijo;

      const [uso] = await knex.raw('SELECT COUNT(*) AS c FROM productos WHERE ?? = ?', [columnaProducto, fila.id]);
      const enUso = Number(uso[0].c);

      if (enUso === 0) {
        await knex.raw(
          'UPDATE ?? SET descripcion = ?, fechaBaja = NOW(), usuarioBaja = ? WHERE id = ?',
          [tabla, nuevaDescripcion, USUARIO_MIGRACION, fila.id]
        );
      } else {
        await knex.raw('UPDATE ?? SET descripcion = ? WHERE id = ?', [tabla, nuevaDescripcion, fila.id]);
      }
      console.log(
        `[catalogos F3] ${tabla} id ${fila.id}: "${fila.descripcion}" -> "${nuevaDescripcion}" ` +
        `(${enUso} producto(s); ${enUso === 0 ? 'dada de baja' : 'queda ACTIVA, revisar a mano'})`
      );
    }
  }

  // 3) UNIQUE sobre la descripción
  for (const { tabla } of TABLAS) {
    if (!(await indiceExiste(knex, tabla, nombreIndice(tabla)))) {
      await knex.raw('ALTER TABLE ?? ADD UNIQUE KEY ?? (descripcion)', [tabla, nombreIndice(tabla)]);
    }
  }
};

exports.down = async function (knex) {
  for (const { tabla } of TABLAS) {
    if (await indiceExiste(knex, tabla, nombreIndice(tabla))) {
      await knex.raw('ALTER TABLE ?? DROP INDEX ??', [tabla, nombreIndice(tabla)]);
    }
    if (await columnaExiste(knex, tabla, 'usuarioBaja')) await knex.raw('ALTER TABLE ?? DROP COLUMN usuarioBaja', [tabla]);
    if (await columnaExiste(knex, tabla, 'fechaBaja')) await knex.raw('ALTER TABLE ?? DROP COLUMN fechaBaja', [tabla]);
  }
};
