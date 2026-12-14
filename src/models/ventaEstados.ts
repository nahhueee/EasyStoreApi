/**
 * IDs internos de procesos de venta (tabla `procesos_venta`).
 * Deben coincidir con ID_PROCESO en el front (venta.constants.ts).
 */
export enum IdProceso {
    FACTURA = 1,
    COTIZACION = 2,
    NOTA_CREDITO = 3,
    NOTA_DEBITO = 4,
    PRESUPUESTO = 5,
    PEDIDO = 6,
    NOTA_EMPAQUE = 7,
    ENTREGA_SIN_CARGO = 8,
    DEVOLUCION_ENTREGA = 9,
    // Obsequio (dic-2026): sale de mercadería sin cargo a cualquier cliente, proceso aparte de la ESC
    // para llevar un control más estricto. Ver HANDOFF-obsequio-y-restriccion-esc.md (D10-D18).
    OBSEQUIO = 10,
    DEVOLUCION_OBSEQUIO = 11,
}

/**
 * Origen del `idProducto` de cada línea de `ventas_productos` (columna `tipoItem`).
 * Se persiste en BD, no cambiar los valores sin migración. Debe coincidir con
 * TIPO_ITEM en el front (venta.constants.ts).
 *
 * `idProducto` es una FK polimórfica: sin este discriminador la única forma de
 * saber contra qué tabla resolverla era mirar `ventas.idProceso`, heurística que
 * se rompía al facturar un Presupuesto (la venta deja de ser presupuesto pero las
 * líneas siguen apuntando a `productos_presupuesto`). Ver migración
 * 20260801120000_add_tipoitem_ventas_productos.
 *
 * PRESUPUESTO = ítem no catalogado: no mueve stock y no tiene talles ni color. El
 * descuento general de la venta SÍ le aplica (se resuelve en el front, ver
 * TopeDescuentoDe en addmod-ventas; acá solo se persiste el importeDescuento ya
 * calculado).
 */
export enum TipoItemVenta {
    CATALOGO = "CATALOGO",
    PRESUPUESTO = "PRESUPUESTO",
}

/**
 * Strings que identifican el tipo de proceso relacionado a una venta
 * (columna `tipoRelacionado`). Se persisten en BD, no cambiar los valores
 * sin migración. Deben coincidir con TIPO_RELACIONADO en el front
 * (venta.constants.ts).
 */
export enum TipoRelacionado {
    PRESUPUESTO = "PRESUPUESTO",
    PEDIDO = "PEDIDO",
    NOTA_EMPAQUE = "NOTA DE EMPAQUE",
}

/**
 * Estados posibles de una venta (columna `estado`). Deben coincidir con
 * ESTADO_VENTA en el front (venta.constants.ts).
 */
export enum EstadoVenta {
    // Estado inicial del Presupuesto (nov-2026): cargado y guardado, seguramente enviado al cliente.
    // Solo aplica a Presupuesto: Pedido/Factura/Cotización siguen naciendo Aprobado.
    EMITIDO = "Emitido",
    APROBADO = "Aprobado",
    APROBADA = "Aprobada",
    PENDIENTE = "Pendiente",
    FINALIZADA = "Finalizada",

    ASOCIADO = "Asociado",
    ASOCIADA = "Asociada",
    // Estado "en uso" del Presupuesto cuando se usó para armar un Pedido o una
    // Nota de Empaque (circuito abierto en otro documento, todavía no hay
    // comprobante ni cobro). Si en cambio el Presupuesto se factura directo
    // (Factura/Cotización), el cierre es real y pasa a FACTURADO (ver
    // RELACION_CIERRE) - ago-2026, antes los dos casos quedaban mezclados acá.
    // Desde nov-2026 también es el estado del Pedido usado para armar una Nota de Empaque (ver
    // ResolverEstadoRelacionado).
    RELACIONADO = "Relacionado",

    FACTURADO = "Facturado",
    FACTURADA = "Facturada",
}

/**
 * Estados en los que un Presupuesto/Pedido/Nota de Empaque ya está CERRADO (circuito terminado:
 * facturado, o presupuesto usado para armar otro documento). Todo lo demás (Aprobado/a, Pendiente,
 * Asociado/a) sigue "pendiente" a efectos del export de Pre-Facturación (oct-2026): todavía no hay
 * comprobante, así que la mercadería sigue afectada. Asociado/a cuenta como pendiente a propósito.
 */
export const ESTADOS_PRE_CERRADOS: string[] = [
    EstadoVenta.FACTURADO, EstadoVenta.FACTURADA, EstadoVenta.FINALIZADA, EstadoVenta.RELACIONADO,
];

/**
 * A qué proceso destino (idProceso) apunta cada tipoRelacionado, y qué
 * estado toma ese relacionado mientras está "en uso" (todavía no cerrado
 * por una Factura/Cotización).
 */
export const RELACION_PROCESO: Record<TipoRelacionado, { idProceso: IdProceso; estadoUso: EstadoVenta }> = {
    [TipoRelacionado.PRESUPUESTO]:  { idProceso: IdProceso.PRESUPUESTO,  estadoUso: EstadoVenta.RELACIONADO },
    [TipoRelacionado.PEDIDO]:       { idProceso: IdProceso.PEDIDO,       estadoUso: EstadoVenta.ASOCIADO },
    [TipoRelacionado.NOTA_EMPAQUE]: { idProceso: IdProceso.NOTA_EMPAQUE, estadoUso: EstadoVenta.ASOCIADA },
};

/**
 * Estado final del relacionado cuando la venta que lo referencia es un
 * cierre (Factura o Cotización). El Presupuesto no aparece acá a propósito:
 * ver comentario de RELACIONADO en EstadoVenta.
 */
export const RELACION_CIERRE: Partial<Record<TipoRelacionado, EstadoVenta>> = {
    [TipoRelacionado.PEDIDO]:       EstadoVenta.FACTURADO,
    [TipoRelacionado.NOTA_EMPAQUE]: EstadoVenta.FACTURADA,
    // Presupuesto facturado directo (sin pasar por Pedido/Nota de Empaque): el
    // circuito cierra con comprobante y cobro, igual que los otros dos. Antes
    // caía a RELACIONADO (ver comentario de EstadoVenta.RELACIONADO), que mezclaba
    // "se usó para armar un Pedido" con "se facturó" - ago-2026.
    [TipoRelacionado.PRESUPUESTO]:  EstadoVenta.FACTURADO,
};

/**
 * Una venta "cierra el circuito" de un relacionado cuando ella misma es una
 * Factura o una Cotización (ambas pueden generarse con o sin comprobante
 * AFIP real - la Cotización nunca tiene datos de AFIP, por eso este chequeo
 * NO debe basarse en si `venta.factura` vino cargado).
 */
export function esProcesoDeCierre(idProceso?: number): boolean {
    return idProceso === IdProceso.FACTURA || idProceso === IdProceso.COTIZACION;
}
/**
 * Procesos que, al guardarse con un relacionado (Nota de Empaque, Pedido, Presupuesto), CIERRAN
 * ese relacionado (Facturada/Facturado). Es esProcesoDeCierre + la Entrega sin cargo: una ESC
 * consume la Nota de Empaque igual que una Factura/Cotización, pero NO es un comprobante con
 * vencimiento (por eso esProcesoDeCierre, que usa ObtenerFechaVencimiento, no la incluye).
 */
export function cierraRelacionado(idProceso?: number): boolean {
    return esProcesoDeCierre(idProceso) || esProcesoSinCargo(idProceso);
}

/**
 * Procesos de salida de mercadería SIN cargo (ESC y Obsequio): descuentan stock, no generan deuda ni
 * cobro, usan comprobante 99 y quedan fuera de saldos/Fondos/estadísticas (no están en PROCESOS_CON_SALDO).
 * Las devoluciones (9 y 11) NO van acá: son movimientos de entrada.
 */
export const PROCESOS_SIN_CARGO: readonly number[] = [IdProceso.ENTREGA_SIN_CARGO, IdProceso.OBSEQUIO];

export function esProcesoSinCargo(idProceso?: number): boolean {
    return idProceso !== undefined && PROCESOS_SIN_CARGO.includes(idProceso);
}

/**
 * Estado final que debe tomar el relacionado (nroRelacionado/tipoRelacionado)
 * de una venta al guardarse.
 */
export function ResolverEstadoRelacionado(idProcesoVenta?: number, tipoRelacionado?: string):
    { idProceso: IdProceso; estado: EstadoVenta } | null {

    const relacion = RELACION_PROCESO[tipoRelacionado as TipoRelacionado];
    if (!relacion) return null;

    // Pedido usado para armar una Nota de Empaque (nov-2026): pasa a Relacionado y no a Asociado. Ya no
    // está abierto (no se factura directo ni vuelve a ofrecerse para otra NE) y no reserva stock: desde
    // ahí reserva la NE al aprobarse. Si la NE se da de baja vuelve a Aprobado (ver DarBajaVenta).
    if (tipoRelacionado === TipoRelacionado.PEDIDO && idProcesoVenta === IdProceso.NOTA_EMPAQUE)
        return { idProceso: relacion.idProceso, estado: EstadoVenta.RELACIONADO };

    const estadoCierre = cierraRelacionado(idProcesoVenta)
        ? RELACION_CIERRE[tipoRelacionado as TipoRelacionado]
        : undefined;

    return {
        idProceso: relacion.idProceso,
        estado: estadoCierre ?? relacion.estadoUso,
    };
}

/**
 * Estados "abiertos" (todavía no usados/cerrados) en los que se permite dar de
 * baja un Presupuesto/Pedido/Nota de Empaque (decisión 19/07/2026). Una vez
 * que el proceso queda Asociado/Relacionado (usado por otro documento) o
 * Facturado/Facturada (cerrado), no se puede dar de baja - dejaría una
 * referencia (nroRelacionado/tipoRelacionado) apuntando a algo inexistente.
 * Factura/Cotización/NC/ND quedan afuera a propósito: no aplica esta baja.
 */
export const ESTADOS_ABIERTOS_BAJA: Partial<Record<IdProceso, EstadoVenta[]>> = {
    [IdProceso.PRESUPUESTO]:  [EstadoVenta.EMITIDO],
    [IdProceso.PEDIDO]:       [EstadoVenta.APROBADO],
    [IdProceso.NOTA_EMPAQUE]: [EstadoVenta.PENDIENTE, EstadoVenta.APROBADA],
};

export function puedeDarseDeBaja(idProceso?: number, estado?: string): boolean {
    const estadosAbiertos = ESTADOS_ABIERTOS_BAJA[idProceso as IdProceso];
    if (!estadosAbiertos) return false;
    return estadosAbiertos.includes(estado as EstadoVenta);
}

/**
 * Estados en los que una Nota de Empaque todavía se puede MODIFICAR (oct-2026, la NE es el
 * paso de control previo a facturar - ver nota-empaque-previo-facturacion). Una NE
 * Asociada (en uso por una factura/cotización en curso) o Facturada (circuito cerrado) no
 * se toca: reabrirla y guardarla la devolvía a Pendiente (ArmarObjetoVenta pisa el estado),
 * con lo que podía aprobarse y facturarse de nuevo (doble facturación). Una NE dada de
 * baja tampoco. Son los mismos estados "abiertos" que habilitan la baja.
 */
export const ESTADOS_EDITABLES_NOTA_EMPAQUE: EstadoVenta[] = [EstadoVenta.PENDIENTE, EstadoVenta.APROBADA];

/**
 * Documentos que RESERVAN stock y en qué estado (oct-2026, reserva de stock por NE; nov-2026: el Pedido dejó de reservar).
 * La reserva es DERIVADA, no se escribe nada en talles_producto: disponible = stock físico -
 * unidades de los documentos de esta tabla que sigan vigentes (sin fechaBaja). Por eso se libera
 * sola al facturar (el estado cambia a Facturado/Facturada y el stock real se descuenta en ese
 * momento), al dar de baja, o al editar una NE Aprobada (vuelve a Pendiente). Una NE Pendiente NO
 * reserva: recién reserva al aprobarse. El Pedido NO reserva (nov-2026): es venta a futuro y puede
 * terminar mandándose a producir, así que no puede impedir facturar mercadería que sí hay en stock.
 * Solo la NE Aprobada (mercadería ya separada y controlada) resta del disponible.
 */
export const ESTADO_QUE_RESERVA_STOCK: Partial<Record<IdProceso, EstadoVenta>> = {
    [IdProceso.NOTA_EMPAQUE]: EstadoVenta.APROBADA,
};

export function puedeEditarseNotaEmpaque(estado?: string, fechaBaja?: unknown): boolean {
    if (fechaBaja) return false;
    return ESTADOS_EDITABLES_NOTA_EMPAQUE.includes(estado as EstadoVenta);
}

/**
 * Fragmento SQL para el nombre visible de un método de pago. Requiere que la
 * query tenga aliasados `mp` (metodos_pago) y `f` (fondos, vía
 * `LEFT JOIN fondos f ON f.id = mp.idFondo`).
 *
 * Extraído como constante compartida (B4-217, sep-2026 - ver
 * HANDOFF-informes-administracion-R1.md §3.6). Antes vivía duplicado e
 * idéntico en VentasRepository.ObtenerReporteAcumulado y
 * VentasRepository.ObtenerPagosVenta, mientras que
 * VentasRepository.ObtenerReporteVentas (columna "Métodos de pago" del informe
 * de ventas actual) mostraba en cambio `mp.nombre` crudo, sin este armado - el
 * mismo pago salía con dos nombres distintos según qué informe se mirara. Toda
 * query nueva que necesite mostrar el método de pago (ej.
 * conciliacionRepository.ts) debe reusar esta constante para no reabrir la
 * inconsistencia.
 */
export const SQL_METODO_PAGO_CASE = `
    CASE
        WHEN mp.tipo = 'CREDITO' THEN CONCAT(f.nombre, ' - Crédito')
        WHEN mp.tipo = 'DEBITO' THEN CONCAT(f.nombre, ' - Débito')
        WHEN mp.tipo = 'TRANSFERENCIA' THEN CONCAT(f.nombre, ' - Transferencia')
        ELSE mp.nombre
    END
`;

/**
 * Descripción fija con la que el frontend persiste el recargo por transferencia como una
 * línea más de ventas_productos (espejo de DESCRIPCION_ITEM_RECARGO_TRANSFERENCIA en
 * ChazaGolfApp venta.constants.ts - no se puede importar entre repos, se duplica el literal).
 */
export const DESCRIPCION_ITEM_RECARGO_TRANSFERENCIA = 'Recargo transferencia 10%';

/**
 * Línea NEGATIVA que la Factura final de una Nota de Empaque lleva por los adelantos facturados
 * vinculados (oct-2026, F3). Se persiste como una línea más de ventas_productos (tipoItem
 * PRESUPUESTO, sin stock) para que el total siga siendo la suma de sus líneas. Espejo de
 * DESCRIPCION_ITEM_ADELANTO en ChazaGolfApp venta.constants.ts. Es un derivado: el front la arma
 * al guardar y no es un ítem editable.
 */
export const DESCRIPCION_ITEM_ADELANTO = 'Adelanto aplicado';

/**
 * Punto de venta del COMPROBANTE (B4-219, oct-2026): el que se le informó a ARCA
 * (ventas_factura.ptoVenta), nunca empresas.puntoVta ni puntos_venta. Un comprobante no
 * fiscal (Cotización, NC/ND X) no tiene fila en ventas_factura -> '9999'. Alias requerido:
 * `vf` = ventas_factura. Mismo criterio que conciliacionRepository.ts. Que el mismo PV se
 * repita entre facturantes distintos es correcto (es único por CUIT): no renumerar.
 */
export const SQL_PUNTO_VENTA_COMPROBANTE = `IF(vf.idVenta IS NOT NULL, LPAD(vf.ptoVenta, 4, '0'), '9999')`;

/**
 * Recargo por transferencia (10%), SIN signo, para queries de reporte con alias
 * `v` = ventas y subqueries `prendas` / `servicios` (ver ObtenerReporteVentas).
 * - Venta con la línea real del recargo en ventas_productos (post 21/09/2026): se usa el
 *   importe de esa línea (prendas.recargo_linea). `prendas.total_prendas` ya la EXCLUYE.
 * - Venta histórica sin línea: 10% del NETO de TODOS los ítems de la factura (productos +
 *   todos los servicios, descontando el importeDescuento real de cada ítem). No usa
 *   v.descuento (cabecera): con descuento por ítem ese campo queda en 0 y el 10% terminaba
 *   calculándose sobre el bruto.
 */
export const SQL_RECARGO_TRANSFERENCIA = `
    IF(IFNULL(prendas.recargo_linea, 0) <> 0,
        prendas.recargo_linea,
        ROUND((
            (IFNULL(prendas.total_prendas, 0) - IFNULL(prendas.descuento_prendas, 0))
            + (IFNULL(servicios.total_servicios, 0) - IFNULL(servicios.descuento_servicios, 0))
        ) * 0.10, 2)
    )
`;

/**
 * Listas de precio cuyo descuento es parte del PRECIO, no un descuento visible (oct-2026,
 * pedido del cliente): Lista 4.0/4.5/5.0 (ids 4, 5, 6 - espejo de LISTA_PRECIO en el frontend,
 * venta.constants.ts; Lista 3.0 = id 2 queda afuera a propósito, esa sí muestra su %).
 * Para estas ventas los reportes tratan el importe como YA neto de lista: Venta = total -
 * importeDescuento, Descuento $ = 0, Descuento % = 0. Aplica igual a ventas históricas
 * (que persistieron bruto + importeDescuento) y a las nuevas (que persisten el unitario ya
 * neto, importeDescuento = 0) - la misma fórmula da lo correcto en las dos.
 */
export const IDS_LISTA_PRECIO_NETO = [4, 5, 6] as const;
export function esListaPrecioNeto(idLista?: number | null): boolean {
    return idLista != null && (IDS_LISTA_PRECIO_NETO as readonly number[]).includes(Number(idLista));
}
/** Fragmento SQL equivalente a esListaPrecioNeto, para queries con alias `v` = ventas. */
export const SQL_LISTA_PRECIO_NETO = `v.idLista IN (${IDS_LISTA_PRECIO_NETO.join(', ')})`;

/**
 * Procesos que generan deuda / venta (lista BLANCA). Toda query que sume `ventas.total` como
 * plata (saldo de CC, Fondos, extracto, estadísticas) tiene que filtrar con esta lista y no con
 * una lista negra de procesos: así un proceso nuevo queda AFUERA por defecto. La Entrega sin
 * cargo (8) y la Devolución de entrega (9) no son deuda ni venta cobrable y no están acá a
 * propósito. Ver HANDOFF-entrega-sin-cargo.md §3.
 */
export const PROCESOS_CON_SALDO = [
    IdProceso.FACTURA,
    IdProceso.COTIZACION,
    IdProceso.NOTA_CREDITO,
    IdProceso.NOTA_DEBITO,
] as const;
/** Fragmento SQL para `idProceso IN (${SQL_PROCESOS_CON_SALDO})`. */
export const SQL_PROCESOS_CON_SALDO = PROCESOS_CON_SALDO.join(', ');

/**
 * Procesos "sin cargo" (dic-2026): ESC (8), Devolución de entrega (9), Obsequio (10) y Devolución de obsequio (11).
 * Se muestran en el extracto de CC y en el Excel de ventas como información (columna "Sin cargo"), pero NUNCA
 * suman a saldos: por eso esta lista NO se mezcla con PROCESOS_CON_SALDO. Las salidas suman y las devoluciones restan.
 */
export const PROCESOS_SALIDA_SIN_CARGO = [IdProceso.ENTREGA_SIN_CARGO, IdProceso.OBSEQUIO] as const;
export const PROCESOS_DEVOLUCION_SIN_CARGO = [IdProceso.DEVOLUCION_ENTREGA, IdProceso.DEVOLUCION_OBSEQUIO] as const;
export const SQL_PROCESOS_SALIDA_SIN_CARGO = PROCESOS_SALIDA_SIN_CARGO.join(', ');
export const SQL_PROCESOS_DEVOLUCION_SIN_CARGO = PROCESOS_DEVOLUCION_SIN_CARGO.join(', ');
export const SQL_PROCESOS_SIN_CARGO_Y_DEVOLUCION = `${SQL_PROCESOS_SALIDA_SIN_CARGO}, ${SQL_PROCESOS_DEVOLUCION_SIN_CARGO}`;
/** Fragmento SQL (alias `v` = ventas): importe firmado de un proceso sin cargo (+ salida, - devolución, 0 el resto). */
export const SQL_IMPORTE_SIN_CARGO = `CASE WHEN v.idProceso IN (${SQL_PROCESOS_SALIDA_SIN_CARGO}) THEN v.total WHEN v.idProceso IN (${SQL_PROCESOS_DEVOLUCION_SIN_CARGO}) THEN -v.total ELSE 0 END`;

/**
 * Motivo de una Entrega sin cargo (columna `ventas.motivoEntrega`). Se persiste en BD, no
 * cambiar los valores sin migración. Debe coincidir con MOTIVO_ENTREGA_SIN_CARGO en el front.
 */
/**
 * tipoRelacionado con el que una Devolución de entrega referencia a su Entrega sin cargo (= descripción
 * del proceso 8, igual que las NC con su comprobante original). NO se agrega a TipoRelacionado a
 * propósito: RELACION_PROCESO es Record<TipoRelacionado,...> y ActualizarEstadoRelacionado empezaría a
 * mutar el estado de la ESC; si está abierta o agotada se deriva de las cantidades devueltas.
 */
export const TIPO_RELACIONADO_ENTREGA_SIN_CARGO = 'ENTREGA SIN CARGO';

/**
 * `tipoRelacionado` de la Devolución de obsequio (proceso 11). Igual que el de la ESC, NO está en TipoRelacionado
 * a propósito (no debe mutar el estado del obsequio). Coincide con `procesos_venta.descripcion` del proceso 10, así
 * ObtenerCantidadesAcreditadas* (que filtran por `venta.proceso`) funcionan sin ramas especiales.
 */
export const TIPO_RELACIONADO_OBSEQUIO = 'OBSEQUIO';

/** Devolución de entrega (9) o de obsequio (11): movimientos de entrada contra una salida sin cargo. */
/**
 * Par de procesos de un circuito sin cargo (F4). 'obsequio' -> 10/11; cualquier otro valor
 * (incluido undefined) -> Entrega sin cargo 8/9, para que quien no manda tipo siga igual que antes.
 */
export function ProcesosSinCargo(tipo?: string) {
    return tipo === 'obsequio'
        ? { emision: IdProceso.OBSEQUIO, devolucion: IdProceso.DEVOLUCION_OBSEQUIO, tipoRelacionado: TIPO_RELACIONADO_OBSEQUIO }
        : { emision: IdProceso.ENTREGA_SIN_CARGO, devolucion: IdProceso.DEVOLUCION_ENTREGA, tipoRelacionado: TIPO_RELACIONADO_ENTREGA_SIN_CARGO };
}

export function esDevolucionSinCargo(idProceso?: number): boolean {
    return idProceso === IdProceso.DEVOLUCION_ENTREGA || idProceso === IdProceso.DEVOLUCION_OBSEQUIO;
}

export enum MotivoEntregaSinCargo {
    EMBAJADOR = "EMBAJADOR",
    EVENTO = "EVENTO",
    OTRO = "OTRO",
}

/**
 * Ids de la tabla `categorias_cliente` (son datos, no constantes del sistema: deben coincidir con la base
 * y con CATEGORIA_CLIENTE del front, venta.constants.ts). La Entrega sin cargo solo se puede emitir a
 * clientes de estas categorías (dic-2026, ver HANDOFF-obsequio-y-restriccion-esc.md). 12 PRESENTES y
 * 15 REGALO / SPONSOR quedan afuera a propósito.
 */
export const CATEGORIA_CLIENTE = {
    EMBAJADOR: 3,
    ACUERDO: 4, // "ACUERDO / PREMIOS"
} as const;
export const CATEGORIAS_CON_ENTREGA_SIN_CARGO: readonly number[] = [CATEGORIA_CLIENTE.EMBAJADOR, CATEGORIA_CLIENTE.ACUERDO];
