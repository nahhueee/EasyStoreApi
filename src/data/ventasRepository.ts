import db from '../db';
import { CantidadAcreditadaProducto, CantidadAcreditadaServicio, CantidadesAcreditadas, NotaCreditoVenta, PagosVenta, ProductosVenta, ServiciosVenta, Venta } from '../models/Venta';
import { ObjQR } from '../models/ObjQR';
import { FacturaVenta } from '../models/FacturaVenta';
import { ProductosRepo } from './productosRepository';
import { ResultSetHeader, RowDataPacket } from 'mysql2';
import { PoolConnection } from 'mysql2/promise';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import logger from '../log/loggerGeneral';
import { Cliente } from '../models/Cliente';
import { ValidarSinMovimientoStock, NotaCreditoSobreFacturaSinStock, AdmiteSinMovimientoStock } from './ventasSinStock';
import { AdelantosDisponibles, AdelantosDeNE, AdelantosDeNEPorNro, GuardarAdelantosNE, ValidarNotaCreditoSobreAdelanto, ValidarMotivoSinProductos, ValidarPermisoSinProductos, ValidarLineasSinProductos } from './ventasAdelantos';
import { Contenido, ContenidoDeVenta, DecidirRegistroOrigen } from './ventasDiferenciasOrigen';
import { ResolverEstadoRelacionado, IdProceso, EstadoVenta, puedeDarseDeBaja, TipoItemVenta, TipoRelacionado, esProcesoDeCierre, esProcesoSinCargo, esDevolucionSinCargo, ProcesosSinCargo, TIPO_RELACIONADO_OBSEQUIO, puedeEditarseNotaEmpaque, SQL_METODO_PAGO_CASE, SQL_LISTA_PRECIO_NETO, SQL_PUNTO_VENTA_COMPROBANTE, SQL_RECARGO_TRANSFERENCIA, DESCRIPCION_ITEM_RECARGO_TRANSFERENCIA, DESCRIPCION_ITEM_ADELANTO, MotivoEntregaSinCargo, CATEGORIAS_CON_ENTREGA_SIN_CARGO, TIPO_RELACIONADO_ENTREGA_SIN_CARGO, ESTADOS_PRE_CERRADOS, SQL_IMPORTE_SIN_CARGO, SQL_PROCESOS_SIN_CARGO_Y_DEVOLUCION } from '../models/ventaEstados';
import { TipoComprobante } from '../models/objFacturar';
import { analizarTalle } from '../services/excelConciliacionService';
import { FeEmisionesRepo } from './feEmisionesRepository';
const moment = require('moment');

// Actualiza el estado del proceso relacionado (Presupuesto/Pedido/Nota de Empaque)
// referenciado por venta.nroRelacionado/tipoRelacionado. Se llama una sola vez por
// guardado (alta o edición), después de tener venta.idProceso definitivo: si la venta
// que se está guardando es un cierre (Factura o Cotización) el relacionado pasa a su
// estado de cierre (Facturado/a, o Relacionado en el caso de Presupuesto); si no, queda
// en su estado "en uso" (Asociado/a). Reemplaza los dos bloques que existían antes
// (uno "al asociar" y otro "al facturar", éste último solo dentro de `if(venta.factura)`),
// que dependían de que la venta tuviera datos de AFIP cargados - una Cotización nunca
// los tiene, así que ese segundo bloque nunca corría para cierres por Cotización.
async function ActualizarEstadoRelacionado(connection, venta: Venta) {
    if (!venta.nroRelacionado || venta.nroRelacionado == 0) return;

    const resultado = ResolverEstadoRelacionado(venta.idProceso, venta.tipoRelacionado);
    if (!resultado) return;

    await connection.query(
        "UPDATE ventas SET estado = ? WHERE nroProceso = ? AND idProceso = ? ",
        [resultado.estado, venta.nroRelacionado, resultado.idProceso]
    );
}

// Calcula la fecha de vencimiento del comprobante (fecha emisión + diasVencimiento
// del cliente), solo para procesos de cierre (Factura/Cotización - ver
// esProcesoDeCierre en ventaEstados.ts). Presupuesto/Pedido/Nota de Empaque/NC/ND
// quedan siempre en null (decisión de negocio, sep-2026). diasVencimiento se lee
// fresco de `clientes` en vez de confiar en el valor que venga en el payload del
// front, para que el cálculo sea auditable contra lo configurado en el ABM al
// momento de emitir. diasVencimiento = 0 (no configurado) también da null. Ver
// migración 20260912120000_add_vencimiento_clientes_ventas.
async function ObtenerFechaVencimiento(connection, idProceso: number | undefined, idCliente: number | undefined, fecha: Date | undefined): Promise<string | null> {
    if (!esProcesoDeCierre(idProceso) || !idCliente) return null;

    const [rows] = await connection.query("SELECT diasVencimiento FROM clientes WHERE id = ?", [idCliente]);
    const diasVencimiento = rows?.[0]?.diasVencimiento ?? 0;
    if (!diasVencimiento) return null;

    return moment(fecha).add(diasVencimiento, 'days').format('YYYY-MM-DD');
}

class VentasRepository{

    //#region REPORTE
    async ObtenerReporteAcumulado(filtros:any){
        const connection = await db.getConnection();
        let filtro:string = "";

        if (filtros.fechas?.length === 2 && filtros.fechas[0] && filtros.fechas[1]) {
            const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');

            filtro += ` AND v.fecha >= '${desde}' AND v.fecha < '${hasta}'`;
        }
        if(filtros.idProceso != 0){
            filtro += " AND v.idProceso = " + filtros.idProceso;
        }
        if(filtros.cliente != 0){
            filtro += " AND v.idCliente = " + filtros.cliente;
        }
        if(filtros.nroProceso && filtros.nroProceso != 0){
            filtro += " AND v.nroProceso = " + filtros.nroProceso;
        }

        try {
            //Obtengo la query segun los filtros
            let query = `
            SELECT
                ${SQL_METODO_PAGO_CASE} AS metodo_pago,
                SUM(
                    CASE
                        -- NC resta (monto guardado positivo, se invierte aquí)
                        WHEN v.idProceso = 3 THEN -vp.monto
                        -- CC: monto real = total venta - lo pagado con otros métodos.
                        -- Por tipo, no por id fijo (12 solo es correcto para la empresa
                        -- 1; mp ya está joineado acá, así que no hace falta subquery
                        -- aparte para resolverlo). Antes esto no disparaba en el resto
                        -- de las empresas y el pago CC cola por el ELSE, mostrando el
                        -- monto nominal como si fuera plata real cobrada por ese método.
                        WHEN mp.tipo = 'CUENTA_CORRIENTE' THEN v.total - COALESCE(otros.total_otros, 0)
                        ELSE vp.monto
                    END
                ) AS total_acumulado

            FROM ventas v
            INNER JOIN ventas_pagos vp
                ON vp.idVenta = v.id
            INNER JOIN metodos_pago mp
                ON mp.id = vp.idMetodo
            LEFT JOIN fondos f
                ON f.id = mp.idFondo
            -- Subquery para calcular lo pagado con métodos distintos a CC (para deducir el monto CC real)
            LEFT JOIN (
                SELECT vpOtros.idVenta, SUM(vpOtros.monto) AS total_otros
                FROM ventas_pagos vpOtros
                JOIN metodos_pago mpOtros ON mpOtros.id = vpOtros.idMetodo
                WHERE mpOtros.tipo <> 'CUENTA_CORRIENTE'
                GROUP BY vpOtros.idVenta
            ) otros ON otros.idVenta = v.id
            WHERE v.fechaBaja IS NULL
                AND (
                    v.estado = 'Finalizada'
                    OR v.estado = 'Facturada'
                )
                -- 'Facturada' también es el estado final de una Nota de Empaque ya
                -- facturada (ver EstadoVenta en ventaEstados.ts): sin este filtro el
                -- reporte la contaba como si fuera una venta real, además de la
                -- Factura/Cotización que efectivamente la facturó.
                AND v.idProceso IN (${IdProceso.FACTURA}, ${IdProceso.COTIZACION}, ${IdProceso.NOTA_CREDITO}, ${IdProceso.NOTA_DEBITO})
            ${filtro}
            -- Se agrupa por el nombre calculado (metodo_pago), no por mp.id: cada
            -- empresa tiene su propia fila en metodos_pago para el mismo método
            -- (ej. "Cuenta Corriente" id=12 para SUCEDE SRL, id=99 para GABEL BRIAN
            -- OSCAR), y agrupar por id hacía que el reporte mostrara el mismo
            -- nombre repetido en varias filas en vez de un único total consolidado.
            GROUP BY metodo_pago
            ORDER BY total_acumulado DESC
        `;

            const [rows] = await connection.query<RowDataPacket[]>(query);
            return rows.map(r => ({ ...r }));

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerReporteVentas(filtros:any){
        const connection = await db.getConnection();
        let filtro:string = "";

        if (filtros.fechas?.length === 2 && filtros.fechas[0] && filtros.fechas[1]) {
            const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');

            filtro += ` AND v.fecha >= '${desde}' AND v.fecha < '${hasta}'`;
        }
        if(filtros.idProceso != 0){
            filtro += " AND v.idProceso = " + filtros.idProceso;
        }
        if(filtros.cliente != 0){
            filtro += " AND v.idCliente = " + filtros.cliente;
        }
        if(filtros.nroProceso && filtros.nroProceso != 0){
            filtro += " AND v.nroProceso = " + filtros.nroProceso;
        }

        try {
            //Obtengo la query segun los filtros
            let query = `
            SELECT
                pv.descripcion AS proceso,
                v.idProceso,
                v.nroProceso,
                -- Dic-2026: importe de ESC / Obsequio (+) y de sus devoluciones (-), para la columna "Sin cargo $" del
                -- Excel. 0 en el resto de los procesos. En estas filas el servicio de Excel pone en 0 Venta/Cobrado/etc.
                ${SQL_IMPORTE_SIN_CARGO} AS sin_cargo,
                p.descripcion AS punto_venta,
                CONCAT(
                    DATE_FORMAT(v.fecha, '%d/%m/%Y'),
                    ' ',
                    IFNULL(v.hora, '')
                ) AS fecha_hora,
                c.nombre AS cliente,
                -- "Venta" se muestra en bruto (IVA incluido) para cerrar siempre contra
                -- "Cobrado". ventas_productos.total YA incluye IVA para CUALQUIER cliente/
                -- lista - no hace falta sumar nada (ago-2026, decisión comercial: se
                -- eliminó la excepción de Mayorista con lista propia/Lista 3, que hasta acá
                -- persistía el precio en NETO y necesitaba este ajuste para mostrar el
                -- bruto real - ver esMayoristaConListaPropia() en el historial de git de
                -- venta.constants.ts).
                -- DEUDA TÉCNICA ACEPTADA (ago-2026, decisión del usuario, sin migración):
                -- ventas HISTÓRICAS de Mayorista con lista propia/Lista 3 hechas ANTES de
                -- este cambio quedaron persistidas en NETO en ventas_productos.total - para
                -- esas, esta columna "Venta" va a mostrar de menos (falta el 21% de IVA) en
                -- este reporte. No se corrige con fecha de corte ni backfill a propósito.
                --
                -- Excepción "sin productos" (NC X / ND X libres, nota-credito-x.component.ts
                -- y nota-debito-x.component.ts): no generan ninguna fila en ventas_productos
                -- ni ventas_servicios, todo el importe vive solo en v.total. Sin este
                -- fallback, "Venta" quedaba en $0,00 aunque "Cobrado" sí mostrara el
                -- importe real - se detecta por ausencia total de ítems (prendas Y
                -- servicios NULL), no por idTComprobante, porque la NC X sí permite cargar
                -- productos reales (ahí sí hay que mostrar el desglose normal). La ND X en
                -- cambio nunca tiene productos (decisión de diseño, ver nota-debito-x.component.ts),
                -- así que ahí el fallback aplica siempre que no haya ítems.
                -- TEMPORAL (jul-2026, sacar cuando el cliente deje de facturar así):
                -- idServicio 8/12/13/14 son "venta sin stock" cargada como servicio a
                -- pedido puntual del cliente, no servicios reales. Se reclasifican acá
                -- a la columna "Venta" solo para el reporte (servicios.total_servicios_venta
                -- más abajo) - no se toca ventas_servicios ni el catálogo de servicios.
                IF(v.idProceso = 3,
                    IF(prendas.total_prendas IS NULL AND servicios.total_servicios IS NULL,
                        v.total,
                        (IFNULL(prendas.total_prendas, 0) - IF(${SQL_LISTA_PRECIO_NETO}, IFNULL(prendas.descuento_prendas, 0), 0)) + IFNULL(servicios.total_servicios_venta, 0)
                    ) * -1,
                    IF(v.idProceso = 4 AND prendas.total_prendas IS NULL AND servicios.total_servicios IS NULL,
                        v.total,
                        (IFNULL(prendas.total_prendas, 0) - IF(${SQL_LISTA_PRECIO_NETO}, IFNULL(prendas.descuento_prendas, 0), 0)) + IFNULL(servicios.total_servicios_venta, 0)
                    )
                ) AS venta,
                -- "servicio" = total_servicios (todos) menos el subtotal ya reclasificado
                -- arriba (total_servicios_venta), para no duplicarlo.
                IF(v.idProceso = 3,
                    (IFNULL(servicios.total_servicios, 0) - IFNULL(servicios.total_servicios_venta, 0) - IF(${SQL_LISTA_PRECIO_NETO}, IFNULL(servicios.descuento_servicios, 0), 0)) * -1,
                    (IFNULL(servicios.total_servicios, 0) - IFNULL(servicios.total_servicios_venta, 0) - IF(${SQL_LISTA_PRECIO_NETO}, IFNULL(servicios.descuento_servicios, 0), 0))
                ) AS servicio,
                -- Suma el importeDescuento REAL persistido por ítem (productos + servicios),
                -- no un recálculo de venta.descuento% asumiendo que el descuento nunca toca
                -- Servicio. Ese supuesto es la política general (topeDescuento=0 para
                -- servicios en catálogo), pero no es una invariante dura: hay ventas
                -- puntuales donde el descuento sí se aplicó a un servicio al momento de
                -- facturar aunque su tope de catálogo HOY sea 0 (ver ventas #69 y #120,
                -- corregidas jul-2026 - "Correccion venta 69/120 servicio LOGO"). El
                -- recálculo naive por % general no reflejaba esos casos y "Venta + Servicio
                -- - Descuento + Ajuste" no cerraba contra "Cobrado". Sumar importeDescuento
                -- real es correcto siempre que el dato esté persistido (confirmado por
                -- auditoría jul-2026: sin casos pendientes fuera de #69/#120).
                IF(${SQL_LISTA_PRECIO_NETO}, 0,
                    IF(v.idProceso = 3,
                        IFNULL(prendas.descuento_prendas, 0) + IFNULL(servicios.descuento_servicios, 0),
                        (IFNULL(prendas.descuento_prendas, 0) + IFNULL(servicios.descuento_servicios, 0)) * -1
                    )
                ) AS des,
                -- Recargo del 10% por transferencia (ajusteTransf=1) - ver
                -- SQL_RECARGO_TRANSFERENCIA (ventaEstados.ts): línea real si existe, si no 10%
                -- del neto de TODOS los ítems (productos + servicios, con su descuento real).
                -- Sin esta columna, "Venta + Servicio -
                -- Descuento" no cerraba contra "Cobrado" en ninguna venta con recargo por
                -- transferencia (pedido explícito del usuario, jul-2026).
                IF(v.ajusteTransf = 1,
                    IF(v.idProceso = 3, (${SQL_RECARGO_TRANSFERENCIA}) * -1, (${SQL_RECARGO_TRANSFERENCIA})),
                    0
                ) AS ajuste,
                -- Adelanto de producción aplicado (factura final por saldo): línea derivada
                -- negativa. Cierra: venta + servicio - des + ajuste + adelanto = cobrado.
                IF(v.idProceso = 3, IFNULL(prendas.adelanto_linea, 0) * -1, IFNULL(prendas.adelanto_linea, 0)) AS adelanto,
                -- IVA discriminado según lo confirmado por AFIP en ventas_factura (mismo
                -- valor que usa factura.service.ts para imprimir "IVA Total" - no se
                -- recalcula acá para no reabrir la discusión neto/bruto por lista de
                -- precio, ya resuelta en ese servicio). NULL cuando no hay comprobante
                -- fiscal con IVA (Factura C, Sin Comprobante, etc.) -> 0.
                -- OJO: esta columna es puramente informativa, no aditiva. El precio de
                -- venta YA INCLUYE el IVA para CUALQUIER cliente/lista (ago-2026, se
                -- eliminó la excepción de mayorista con lista propia que hasta acá tenía
                -- precio neto con IVA sumado aparte - ver esMayoristaConListaPropia() en el
                -- historial de git de venta.constants.ts), así que Venta+Servicio-Descuento
                -- +Ajuste ya cierra contra Cobrado SIN sumarle esta columna, sin excepciones.
                -- Ventas HISTÓRICAS de mayorista con lista propia (anteriores a este cambio)
                -- siguen siendo la excepción real en los datos - deuda técnica aceptada, ver
                -- comentario de la columna "venta" más arriba.
                IF(v.idProceso = 3, IFNULL(vf.iva, 0) * -1, IFNULL(vf.iva, 0)) AS iva21,
                IF(v.idProceso = 3, v.total * -1, v.total) cobrado,
                -- % efectivo (Descuento$/Bruto$), no v.descuento (cabecera) directo: con
                -- descuento por ítem (ago-2026) la cabecera puede quedar en 0% mientras
                -- "des" (arriba) sí tiene plata real -> mostraba "0 %" al lado de un
                -- Descuento $ distinto de cero, contradictorio en la misma fila. Reusa las
                -- mismas subqueries que ya alimenta "des", sin JOINs nuevos. NULLIF evita
                -- división por cero en ventas sin ítems (NC/ND "X" libre) - el IFNULL de
                -- afuera resuelve ese caso a "0 %".
                CONCAT(
                    IFNULL(
                        IF(${SQL_LISTA_PRECIO_NETO}, 0, ROUND(
                            (IFNULL(prendas.descuento_prendas, 0) + IFNULL(servicios.descuento_servicios, 0))
                            / NULLIF(IFNULL(prendas.total_prendas, 0) + IFNULL(servicios.total_servicios, 0), 0)
                            * 100,
                        2)),
                    0),
                    ' %'
                ) AS descuento,
                com.descripcion AS comprobante,
                CONCAT(
                    ${SQL_PUNTO_VENTA_COMPROBANTE},
                    '-',
                    LPAD(
                        IFNULL(
                            CASE
                                -- 99 = Sin Comprobante, 100 = NC "X", 101 = ND "X"
                                -- (nota-credito-x.component.ts / nota-debito-x.component.ts,
                                -- internas, no pasan por AFIP/ARCA) - ninguna genera fila
                                -- en ventas_factura, por eso vf.ticket es NULL y sin este caso
                                -- especial el N° de comprobante quedaba en 0.
                                WHEN v.idTComprobante IN (99, 100, 101) THEN v.nroProceso
                                ELSE vf.ticket
                            END,
                            0
                        ), 8, '0'
                    )
                ) AS nro_comprobante,
                pagos.metodos, pagos.montos,
                -- Sin movimiento de stock (la venta o, si es NC, la que anula): la mercadería no se entregó,
                -- no cuenta como prendas. Los importes no cambian.
                IF((IFNULL(v.sinMovimientoStock, 0) = 1 OR IFNULL(vfo.sinMovimientoStock, 0) = 1), 0,
                   IF(v.idProceso = 3, prendas.cantidad_prendas * -1, prendas.cantidad_prendas)) cantidad_prendas,
                -- Mismo criterio de signo que cantidad_prendas: la NC guarda la cantidad
                -- en positivo en ventas_servicios (ver InsertServicioVenta) y se niega aca,
                -- para que el neto del periodo sea "vendido - acreditado".
                IF(v.idProceso = 3, servicios.cantidad_servicios * -1, servicios.cantidad_servicios) cantidad_servicios,
                e.razonSocial AS facturante
            FROM ventas v

            LEFT JOIN procesos_venta pv 
                ON pv.id = v.idProceso

            LEFT JOIN clientes c 
                ON c.id = v.idCliente

            LEFT JOIN tipos_comprobantes com 
                ON com.id = v.idTComprobante

            LEFT JOIN puntos_venta p 
                ON p.id = v.idPunto

            LEFT JOIN empresas e 
                ON e.id = v.idEmpresa

            -- Factura/Cotización que anula una NC (ver cantidad_prendas). No duplica filas: UNIQUE(idProceso, nroProceso).
            LEFT JOIN ventas vfo
                ON v.idProceso = ${IdProceso.NOTA_CREDITO}
               AND vfo.nroProceso = v.nroRelacionado
               AND vfo.idProceso = CASE v.tipoRelacionado
                                     WHEN 'FACTURA' THEN ${IdProceso.FACTURA}
                                     WHEN 'COTIZACION' THEN ${IdProceso.COTIZACION}
                                   END

            LEFT JOIN ventas_factura vf 
                ON vf.idVenta = v.id

            LEFT JOIN (
                SELECT 
                    vp.idVenta,

                    -- B4-217: mismo nombre que la hoja Acumulado (constante compartida), no
                    -- mp.nombre crudo. El ORDER BY sigue siendo mp.nombre en ambos GROUP_CONCAT
                    -- (formatearMontosPago alinea metodos y montos por posición).
                    GROUP_CONCAT(
                        ${SQL_METODO_PAGO_CASE}
                        ORDER BY mp.nombre
                        SEPARATOR ';'
                    ) AS metodos,

                    GROUP_CONCAT(
                        vp.monto
                        ORDER BY mp.nombre
                        SEPARATOR ';'
                    ) AS montos

                FROM ventas_pagos vp
                INNER JOIN metodos_pago mp 
                    ON mp.id = vp.idMetodo
                LEFT JOIN fondos f
                    ON f.id = mp.idFondo

                GROUP BY vp.idVenta
            ) pagos 
                ON pagos.idVenta = v.id

            LEFT JOIN (
                SELECT
                    idVenta,
                    -- cantidad_prendas cuenta SOLO items de catalogo: un item no catalogado
                    -- (tipoItem='PRESUPUESTO') no tiene talles ni stock y no es una prenda,
                    -- asi que sumarlo desvirtuaba el conteo. Los importes (total_prendas /
                    -- descuento_prendas) SI los incluyen: son plata facturada y tienen que
                    -- seguir cerrando contra "Cobrado".
                    SUM(CASE WHEN tipoItem = '${TipoItemVenta.CATALOGO}' THEN cantidad ELSE 0 END) AS cantidad_prendas,
                    -- total_prendas EXCLUYE la línea real del recargo por transferencia (se
                    -- informa aparte en recargo_linea): si no, inflaba la columna "Venta", el
                    -- Descuento % y la base sobre la que se recalculaba el recargo (cobrado 2 veces).
                    -- Idem la línea derivada "Adelanto aplicado" (factura final por saldo): va en su
                    -- propia columna (adelanto_linea, negativa) para que "Venta" siga siendo el
                    -- total de la NE y no se mezcle con el descuento comercial.
                    SUM(CASE WHEN IFNULL(descripcion, '') NOT IN ('${DESCRIPCION_ITEM_RECARGO_TRANSFERENCIA}', '${DESCRIPCION_ITEM_ADELANTO}') THEN total ELSE 0 END) AS total_prendas,
                    SUM(importeDescuento) AS descuento_prendas,
                    SUM(CASE WHEN descripcion = '${DESCRIPCION_ITEM_RECARGO_TRANSFERENCIA}' THEN total ELSE 0 END) AS recargo_linea,
                    SUM(CASE WHEN descripcion = '${DESCRIPCION_ITEM_ADELANTO}' THEN total ELSE 0 END) AS adelanto_linea
                FROM ventas_productos
                GROUP BY idVenta
            ) prendas
                ON prendas.idVenta = v.id

            LEFT JOIN (
                SELECT
                    idVenta,
                    SUM(total) AS total_servicios,
                    SUM(importeDescuento) AS descuento_servicios,
                    -- Cantidad de unidades de servicio facturadas en la venta. A diferencia
                    -- de las columnas de importe, NO excluye los idServicio reclasificados
                    -- abajo (6/8/12/13/14, el parche de "venta sin stock"): decision
                    -- explicita del cliente (ago-2026). El motivo es que la hoja "Servicios"
                    -- del Excel desglosa por idServicio, asi que esas lineas quedan
                    -- visibles e identificables en vez de fundirse en un unico numero, y
                    -- el dia que se migre el parche a items no catalogados desaparecen
                    -- solas sin tener que tocar esta query.
                    SUM(cantidad) AS cantidad_servicios,
                    -- TEMPORAL (jul-2026): subtotal de los idServicio usados para
                    -- facturar "venta sin stock" - ver comentario en columna "venta".
                    SUM(CASE WHEN idServicio IN (6, 8, 12, 13, 14) THEN total ELSE 0 END) AS total_servicios_venta
                FROM ventas_servicios
                GROUP BY idVenta
            ) servicios
                ON servicios.idVenta = v.id

            WHERE
                v.fechaBaja IS NULL
                AND v.estado IN ('Finalizada', 'Facturada')
                -- Solo comprobantes reales: excluye Presupuesto/Pedido/Nota de Empaque
                -- aunque su estado final coincida en el string (ver comentario en
                -- ObtenerReporteAcumulado).
                -- Dic-2026: también ESC / Obsequio y sus devoluciones (procesos 8-11), solo informativas: no suman a
                -- Venta ni Cobrado, van en la columna "sin_cargo" (ver excelVentasService).
                AND v.idProceso IN (${IdProceso.FACTURA}, ${IdProceso.COTIZACION}, ${IdProceso.NOTA_CREDITO}, ${IdProceso.NOTA_DEBITO}, ${SQL_PROCESOS_SIN_CARGO_Y_DEVOLUCION})
                ${filtro}
                ORDER BY v.fecha DESC, v.hora DESC;
            `

            const [rows] = await connection.query<RowDataPacket[]>(query);
            return rows.map(r => ({ ...r }));

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerReporteDetalles(filtros:any){
        const connection = await db.getConnection();
        let filtro:string = "";

        if (filtros.fechas?.length === 2 && filtros.fechas[0] && filtros.fechas[1]) {
            const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');

            filtro += ` AND v.fecha >= '${desde}' AND v.fecha < '${hasta}'`;
        }
        if(filtros.idProceso != 0){
            filtro += " AND v.idProceso = " + filtros.idProceso;
        }
        if(filtros.cliente != 0){
            filtro += " AND v.idCliente = " + filtros.cliente;
        }
        if(filtros.nroProceso && filtros.nroProceso != 0){
            filtro += " AND v.nroProceso = " + filtros.nroProceso;
        }

        try {
            //Obtengo la query segun los filtros
            let query = `
            SELECT CONCAT(DATE_FORMAT(v.fecha, '%d/%m/%Y'),' ',IFNULL(v.hora, '')) AS fecha_hora, p.descripcion punto_venta, c.nombre cliente, e.razonSocial facturante,
                CONCAT(
                    LPAD(IFNULL(e.puntoVta, 0), 4, '0'),
                    '-',
                    LPAD(IFNULL(v.id,0), 8, '0')
                ) AS remito,
                CONCAT(
                    ${SQL_PUNTO_VENTA_COMPROBANTE},
                    '-',
                    LPAD(
                        IFNULL(
                            CASE
                                -- 99 = Sin Comprobante, 100 = NC "X", 101 = ND "X" (nota-credito-x /
                                -- nota-debito-x.component.ts, internas, no pasan por AFIP/ARCA) -
                                -- mismo fix que en ObtenerReporteVentas/nro_comprobante.
                                WHEN v.idTComprobante IN (99, 100, 101) THEN v.nroProceso
                                ELSE vf.ticket
                            END,
                            0
                        ), 8, '0'
                    )
                ) AS comprobante,
                pv.descripcion AS proceso,
                tp.descripcion producto,
                sp.descripcion tipo,
                g.descripcion genero,
                prod.codigo,
                prod.nombre articulo,
                m.descripcion material,
                col.descripcion color,
                IF(v.idProceso = 3, t1 * -1, t1) XS,
                IF(v.idProceso = 3, t2 * -1, t2) S,
                IF(v.idProceso = 3, t3 * -1, t3) M,
                IF(v.idProceso = 3, t4 * -1, t4) L,
                IF(v.idProceso = 3, t5 * -1, t5) XL,
                IF(v.idProceso = 3, t6 * -1, t6) XXL,
                IF(v.idProceso = 3, t7 * -1, t7) '3XL',
                IF(v.idProceso = 3, t8 * -1, t8) '4XL',
                IF(v.idProceso = 3, t9 * -1, t9) '5XL',
                IF(v.idProceso = 3, t10 * -1, t10) '6XL',
                IF(v.idProceso = 3, vp.cantidad * -1, vp.cantidad) total
            FROM ventas v
                LEFT JOIN puntos_venta p ON p.id = v.idPunto
                LEFT JOIN clientes c ON c.id = v.idCliente
                LEFT JOIN empresas e ON e.id = v.idEmpresa
                LEFT JOIN ventas_factura vf ON vf.idVenta = v.id
                LEFT JOIN procesos_venta pv ON pv.id = v.idProceso
                LEFT JOIN ventas_productos vp ON vp.idVEnta = v.id
                -- El JOIN al catalogo va condicionado por tipoItem: sin eso, una linea no
                -- catalogada (idProducto apunta a productos_presupuesto) matcheaba el
                -- producto del catalogo que tuviera ese mismo id y el reporte mostraba
                -- articulo/color/material de un producto ajeno. Las dos tablas tienen
                -- numeracion independiente y ambas arrancan en 1.
                LEFT JOIN productos prod ON prod.id = vp.idProducto AND vp.tipoItem = '${TipoItemVenta.CATALOGO}'
                LEFT JOIN tipos_producto tp ON tp.id = prod.idTipo
                LEFT JOIN subtipos_producto sp ON sp.id = prod.idSubtipo
                LEFT JOIN materiales m ON m.id = prod.idMaterial
                LEFT JOIN generos g ON g.id = prod.idGenero
                LEFT JOIN colores col ON col.id = prod.idColor
                -- Factura/Cotización que anula una NC: si fue sin movimiento de stock, ni ella ni la NC van al detalle.
                LEFT JOIN ventas vfo
                    ON v.idProceso = ${IdProceso.NOTA_CREDITO}
                   AND vfo.nroProceso = v.nroRelacionado
                   AND vfo.idProceso = CASE v.tipoRelacionado
                                         WHEN 'FACTURA' THEN ${IdProceso.FACTURA}
                                         WHEN 'COTIZACION' THEN ${IdProceso.COTIZACION}
                                       END
            WHERE
                v.fechaBaja IS NULL
                AND v.estado IN ('Finalizada','Facturada')
                -- Solo comprobantes reales: excluye Presupuesto/Pedido/Nota de Empaque
                -- aunque su estado final coincida en el string (ver comentario en
                -- ObtenerReporteAcumulado).
                AND v.idProceso IN (${IdProceso.FACTURA}, ${IdProceso.COTIZACION}, ${IdProceso.NOTA_CREDITO}, ${IdProceso.NOTA_DEBITO})
                -- Excluye filas sin cantidad real de producto: ventas solo de
                -- servicios (LEFT JOIN sin fila en ventas_productos -> cantidad
                -- NULL, ej. Venta Julián Etulain) y líneas cargadas con cantidad=0
                -- a propósito (ej. ajuste de precio especial sin afectar stock,
                -- caso Graciela Bolzan). Ninguna de las dos afecta stock real, no
                -- deberían aparecer en un reporte pensado por cantidad de prendas.
                AND IFNULL(vp.cantidad, 0) <> 0
                -- Mismo criterio: los items no catalogados no tienen NINGUNA de las columnas
                -- de esta hoja (tipo, genero, material, color, talles) - solo aportarian una
                -- fila en blanco. Se excluyen del desglose por talle; su importe sigue
                -- contando en la hoja Ventas, que es donde corresponde.
                AND vp.tipoItem = '${TipoItemVenta.CATALOGO}'
                AND IFNULL(v.sinMovimientoStock, 0) = 0
                AND IFNULL(vfo.sinMovimientoStock, 0) = 0
                ${filtro}
            ORDER BY v.fecha DESC, v.hora DESC;
            `

            const [rows] = await connection.query<RowDataPacket[]>(query);
            return rows.map(r => ({ ...r }));

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Reporte agrupado POR SERVICIO (no por venta): responde "cuantas unidades netas de
    // cada servicio se facturaron en el periodo", que es la pregunta que la columna
    // cantidad_servicios de ObtenerReporteVentas no puede contestar (ahi el numero sale
    // agregado por venta, mezclando servicios de unidades distintas - "LOGO" cuenta
    // prendas bordadas, "Flete" cuenta 1 = una vez).
    // Neto = facturado menos acreditado: la NC (idProceso 3) guarda cantidad/total en
    // positivo y se niegan aca, mismo criterio que el resto de los reportes.
    async ObtenerReporteServicios(filtros:any){
        const connection = await db.getConnection();
        let filtro:string = "";

        if (filtros.fechas?.length === 2 && filtros.fechas[0] && filtros.fechas[1]) {
            const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');

            filtro += ` AND v.fecha >= '${desde}' AND v.fecha < '${hasta}'`;
        }
        if(filtros.idProceso != 0){
            filtro += " AND v.idProceso = " + filtros.idProceso;
        }
        if(filtros.cliente != 0){
            filtro += " AND v.idCliente = " + filtros.cliente;
        }
        if(filtros.nroProceso && filtros.nroProceso != 0){
            filtro += " AND v.nroProceso = " + filtros.nroProceso;
        }

        try {
            //Obtengo la query segun los filtros
            let query = `
            SELECT
                vs.idServicio,
                IFNULL(s.codigo, '') AS codigo,
                -- LEFT JOIN + fallback a proposito: si un idServicio quedo huerfano
                -- (borrado del catalogo, ver EliminarServicio) la fila tiene que seguir
                -- apareciendo con su cantidad, no desaparecer en silencio del reporte.
                IFNULL(s.descripcion, CONCAT('(servicio eliminado #', vs.idServicio, ')')) AS descripcion,
                SUM(IF(v.idProceso = 3, vs.cantidad * -1, vs.cantidad)) AS cantidad_neta,
                SUM(IF(v.idProceso = 3, vs.total * -1, vs.total)) AS importe_neto
            FROM ventas v
                INNER JOIN ventas_servicios vs ON vs.idVenta = v.id
                LEFT JOIN servicios s ON s.id = vs.idServicio
            WHERE
                v.fechaBaja IS NULL
                AND v.estado IN ('Finalizada', 'Facturada')
                -- Mismo recorte que ObtenerReporteVentas/ObtenerReporteDetalles: solo
                -- comprobantes reales, excluye Presupuesto/Pedido/Nota de Empaque aunque
                -- su estado final coincida en el string (ver ObtenerReporteAcumulado).
                AND v.idProceso IN (${IdProceso.FACTURA}, ${IdProceso.COTIZACION}, ${IdProceso.NOTA_CREDITO}, ${IdProceso.NOTA_DEBITO})
                ${filtro}
            GROUP BY vs.idServicio, s.codigo, s.descripcion
            ORDER BY cantidad_neta DESC;
            `

            const [rows] = await connection.query<RowDataPacket[]>(query);
            return rows.map(r => ({ ...r }));

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    //#region REPORTE ENTREGAS SIN CARGO
    // Export "Entregas sin cargo" (F4.1). Independiente de los reportes de ventas: esos tienen el
    // signo de la NC fijo en idProceso = 3 y no traen precio/costo por linea. Aca entran las
    // Entregas sin cargo (8, en positivo) y sus Devoluciones (9, en negativo) para ver el neto.
    // Filtros: los de la pantalla de Facturacion (fechas + cliente). Sin filtro por motivo.
    private FiltroEntregasSinCargo(filtros:any):string {
        const p = ProcesosSinCargo(filtros?.tipo);
        let filtro = ` AND v.idProceso IN (${p.emision}, ${p.devolucion})`;
        const idCliente = Number(filtros?.cliente) || 0;
        if(idCliente != 0) filtro += ` AND v.idCliente = ${idCliente}`;
        if (filtros?.fechas?.length === 2 && filtros.fechas[0] && filtros.fechas[1]) {
            const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');
            filtro += ` AND v.fecha >= '${desde}' AND v.fecha < '${hasta}'`;
        }
        return filtro;
    }

    // Una fila por linea (prenda, no catalogado o servicio). cantidad y total ya vienen con signo
    // (devolucion = negativo). costoUnitario: en la ESC es el guardado en la linea; en la
    // devolucion es el promedio ponderado de las lineas de SU ESC para el mismo producto (la
    // devolucion resuelve el costo vigente al emitirse, que puede diferir del de la entrega: asi
    // ESC - devolucion netea exacto a costo). NULL = sin costo (nunca se informa como 0).
    async ObtenerReporteEntregasSinCargo(filtros:any){
        const connection = await db.getConnection();
        try {
            const filtro = this.FiltroEntregasSinCargo(filtros);
            const p = ProcesosSinCargo(filtros?.tipo);
            const signo = `IF(v.idProceso = ${p.devolucion}, -1, 1)`;

            const queryProductos = `
            SELECT
                v.id AS idVenta,
                v.idProceso,
                v.nroProceso,
                v.nroRelacionado,
                v.fecha,
                v.hora,
                c.nombre AS cliente,
                v.motivoEntrega,
                v.observacion,
                vp.id AS idLinea,
                IF(vp.tipoItem = '${TipoItemVenta.CATALOGO}', 'Prenda', 'No catalogado') AS tipoItem,
                prod.codigo AS codigo,
                IF(vp.tipoItem = '${TipoItemVenta.CATALOGO}', prod.nombre, vp.descripcion) AS articulo,
                vp.cantidad * ${signo} AS cantidad,
                vp.precio AS precio,
                vp.total * ${signo} AS total,
                IF(v.idProceso = ${p.devolucion},
                    (SELECT SUM(e.costoUnitario * e.cantidad) / SUM(e.cantidad)
                       FROM ventas_productos e
                       INNER JOIN ventas esc ON esc.id = e.idVenta
                            AND esc.idProceso = ${p.emision}
                            AND esc.nroProceso = v.nroRelacionado
                            AND esc.fechaBaja IS NULL
                      WHERE e.idProducto = vp.idProducto AND e.tipoItem = vp.tipoItem
                        AND e.costoUnitario IS NOT NULL AND e.cantidad > 0),
                    vp.costoUnitario) AS costoUnitario
            FROM ventas v
                INNER JOIN ventas_productos vp ON vp.idVenta = v.id
                LEFT JOIN clientes c ON c.id = v.idCliente
                LEFT JOIN productos prod ON prod.id = vp.idProducto AND vp.tipoItem = '${TipoItemVenta.CATALOGO}'
            WHERE v.fechaBaja IS NULL
                ${filtro}
                AND IFNULL(vp.cantidad, 0) <> 0
            ORDER BY v.fecha, v.hora, v.id, vp.id;
            `;

            // Los servicios no tienen costo: costoUnitario = NULL (sin costo).
            const queryServicios = `
            SELECT
                v.id AS idVenta,
                v.idProceso,
                v.nroProceso,
                v.nroRelacionado,
                v.fecha,
                v.hora,
                c.nombre AS cliente,
                v.motivoEntrega,
                v.observacion,
                vs.id AS idLinea,
                'Servicio' AS tipoItem,
                s.codigo AS codigo,
                IFNULL(s.descripcion, CONCAT('(servicio eliminado #', vs.idServicio, ')')) AS articulo,
                vs.cantidad * ${signo} AS cantidad,
                vs.precio AS precio,
                vs.total * ${signo} AS total,
                NULL AS costoUnitario
            FROM ventas v
                INNER JOIN ventas_servicios vs ON vs.idVenta = v.id
                LEFT JOIN clientes c ON c.id = v.idCliente
                LEFT JOIN servicios s ON s.id = vs.idServicio
            WHERE v.fechaBaja IS NULL
                ${filtro}
                AND IFNULL(vs.cantidad, 0) <> 0
            ORDER BY v.fecha, v.hora, v.id, vs.id;
            `;

            const [productos] = await connection.query<RowDataPacket[]>(queryProductos);
            const [servicios] = await connection.query<RowDataPacket[]>(queryServicios);
            return [...productos, ...servicios].map(r => ({ ...r }));
        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    //#region REPORTE PRE-FACTURACION
    // Export de la pantalla Pre-Facturación (Presupuesto/Pedido/Nota de Empaque, idProceso 5/6/7).
    // Mismos filtros que el listado (proceso, N°, fecha, fecha de entrega, cliente) y mismo recorte:
    // todo lo no dado de baja, SIN filtrar por estado (el estado viaja como columna). A diferencia de
    // los reportes de facturación, el rango de fechas es opcional.
    private FiltroPreFacturacion(filtros:any):string {
        let filtro = ` AND v.idProceso IN (${IdProceso.PRESUPUESTO}, ${IdProceso.PEDIDO}, ${IdProceso.NOTA_EMPAQUE})`;

        const idProceso = Number(filtros?.idProceso) || 0;
        if(idProceso != 0) filtro += ` AND v.idProceso = ${idProceso}`;

        const nroProceso = Number(filtros?.nroProceso) || 0;
        if(nroProceso != 0) filtro += ` AND v.nroProceso = ${nroProceso}`;

        // Estado: opcional (oct-2026). Sin estado el export sigue sin filtrar por estado, como
        // siempre; con estado coincide con lo que se ve en el listado filtrado.
        filtro += FiltroEstadoSql(filtros?.estado);

        const idCliente = Number(filtros?.cliente) || 0;
        if(idCliente != 0) filtro += ` AND v.idCliente = ${idCliente}`;

        if (filtros?.fechas?.length === 2 && filtros.fechas[0] && filtros.fechas[1]) {
            const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');
            filtro += ` AND v.fecha >= '${desde}' AND v.fecha < '${hasta}'`;
        }
        if (filtros?.fechasEntrega?.length === 2 && filtros.fechasEntrega[0] && filtros.fechasEntrega[1]) {
            const desde = moment.utc(filtros.fechasEntrega[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechasEntrega[1]).add(1, 'day').format('YYYY-MM-DD');
            filtro += ` AND v.fechaEntrega >= '${desde}' AND v.fechaEntrega < '${hasta}'`;
        }
        return filtro;
    }

    // Hoja "Documentos": una fila por Presupuesto/Pedido/Nota de Empaque.
    async ObtenerReportePreFacturacion(filtros:any){
        const connection = await db.getConnection();
        try {
            const query = `
            SELECT
                v.id AS idVenta,
                pv.descripcion AS proceso,
                v.nroProceso,
                v.fecha,
                v.hora,
                v.fechaEntrega,
                c.nombre AS cliente,
                v.estado,
                v.tipoRelacionado,
                v.nroRelacionado,
                v.total,
                v.observacion,
                v.motivoEntrega,
                IFNULL(prendas.cantidad_prendas, 0) AS cantidad_prendas,
                IFNULL(servicios.cantidad_servicios, 0) AS cantidad_servicios
            FROM ventas v
                LEFT JOIN procesos_venta pv ON pv.id = v.idProceso
                LEFT JOIN clientes c ON c.id = v.idCliente
                LEFT JOIN (
                    SELECT idVenta, SUM(cantidad) AS cantidad_prendas
                    FROM ventas_productos
                    WHERE tipoItem = '${TipoItemVenta.CATALOGO}'
                    GROUP BY idVenta
                ) prendas ON prendas.idVenta = v.id
                LEFT JOIN (
                    SELECT idVenta, SUM(cantidad) AS cantidad_servicios
                    FROM ventas_servicios
                    GROUP BY idVenta
                ) servicios ON servicios.idVenta = v.id
            WHERE v.fechaBaja IS NULL
                ${this.FiltroPreFacturacion(filtros)}
            ORDER BY v.fecha DESC, v.hora DESC, v.id DESC;
            `;
            const [rows] = await connection.query<RowDataPacket[]>(query);
            return rows.map(r => ({ ...r }));
        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Hoja "Detalle": una fila por línea (prenda de catálogo, ítem no catalogado o servicio) de los
    // mismos documentos. Los talles van en columnas (t1..t10). Excluye la línea real del recargo por
    // transferencia (no es mercadería) y las líneas con cantidad 0 (mismo criterio que la hoja
    // Detalle de ventas). Devuelve filas planas; el orden por documento lo resuelve el servicio.
    async ObtenerDetallePreFacturacion(filtros:any){
        const connection = await db.getConnection();
        try {
            const filtro = this.FiltroPreFacturacion(filtros);

            const queryProductos = `
            SELECT
                v.id AS idVenta,
                vp.id AS idLinea,
                vp.idProducto,
                IF(vp.tipoItem = '${TipoItemVenta.CATALOGO}', 'Prenda', 'No catalogado') AS tipoItem,
                tp.descripcion AS producto,
                sp.descripcion AS tipo,
                g.descripcion AS genero,
                prod.codigo AS codigo,
                IF(vp.tipoItem = '${TipoItemVenta.CATALOGO}', prod.nombre, vp.descripcion) AS articulo,
                m.descripcion AS material,
                col.descripcion AS color,
                vp.t1, vp.t2, vp.t3, vp.t4, vp.t5, vp.t6, vp.t7, vp.t8, vp.t9, vp.t10,
                vp.talles AS tallesLabel,
                vp.cantidad
            FROM ventas v
                INNER JOIN ventas_productos vp ON vp.idVenta = v.id
                -- JOIN al catálogo condicionado por tipoItem (ver ObtenerReporteDetalles).
                LEFT JOIN productos prod ON prod.id = vp.idProducto AND vp.tipoItem = '${TipoItemVenta.CATALOGO}'
                LEFT JOIN tipos_producto tp ON tp.id = prod.idTipo
                LEFT JOIN subtipos_producto sp ON sp.id = prod.idSubtipo
                LEFT JOIN materiales m ON m.id = prod.idMaterial
                LEFT JOIN generos g ON g.id = prod.idGenero
                LEFT JOIN colores col ON col.id = prod.idColor
            WHERE v.fechaBaja IS NULL
                ${filtro}
                AND IFNULL(vp.cantidad, 0) <> 0
                AND IFNULL(vp.descripcion, '') <> '${DESCRIPCION_ITEM_RECARGO_TRANSFERENCIA}'
            ORDER BY v.id, vp.id;
            `;

            const queryServicios = `
            SELECT
                v.id AS idVenta,
                vs.id AS idLinea,
                'Servicio' AS tipoItem,
                s.codigo AS codigo,
                IFNULL(s.descripcion, CONCAT('(servicio eliminado #', vs.idServicio, ')')) AS articulo,
                vs.cantidad
            FROM ventas v
                INNER JOIN ventas_servicios vs ON vs.idVenta = v.id
                LEFT JOIN servicios s ON s.id = vs.idServicio
            WHERE v.fechaBaja IS NULL
                ${filtro}
                AND IFNULL(vs.cantidad, 0) <> 0
            ORDER BY v.id, vs.id;
            `;

            const [productos] = await connection.query<RowDataPacket[]>(queryProductos);
            const [servicios] = await connection.query<RowDataPacket[]>(queryServicios);
            return { productos: productos.map(r => ({ ...r })), servicios: servicios.map(r => ({ ...r })) };
        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#region INFORME PEDIDOS PENDIENTES
    // Informe de pedidos pendientes de entrega (nov-2026, pedido del cliente): sirve a Producción y a
    // Administración (la diferencia, el Total, la resuelve el servicio Excel) y marca los pedidos que no
    // se pueden entregar por falta de stock. Reutiliza las queries del export de Pre-Facturación.
    //
    // "Pendiente de entrega" NO es lo mismo que "no cerrado" (ESTADOS_PRE_CERRADOS): un Pedido pasado a
    // Nota de Empaque queda Relacionado y sigue sin entregarse hasta que esa NE se factura. Entonces:
    //  - Aprobado / Asociado: pendiente.
    //  - Relacionado: pendiente salvo que exista una NE vigente de ese Pedido ya Facturada.
    // Stock: se compara contra el DISPONIBLE (físico - NE aprobadas) consumiéndolo pedido por pedido en
    // orden de fecha de entrega (si dos piden la última prenda, el segundo queda sin stock). Los pedidos
    // con una NE Aprobada se excluyen del chequeo: esa mercadería ya está reservada para ellos.
    async ObtenerPedidosPendientes(filtros:any){
        const fechasEntrega = filtros?.fechasEntrega;
        const base = { idProceso: IdProceso.PEDIDO, fechasEntrega };

        const connection = await db.getConnection();
        let estadoPedidos: RowDataPacket[];
        try {
            const desde = moment.utc(fechasEntrega[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(fechasEntrega[1]).add(1, 'day').format('YYYY-MM-DD');
            const neVigente = (estado: string) => `
                EXISTS (SELECT 1 FROM ventas ne
                        WHERE ne.idProceso = ${IdProceso.NOTA_EMPAQUE}
                          AND ne.tipoRelacionado = '${TipoRelacionado.PEDIDO}'
                          AND ne.nroRelacionado = v.nroProceso
                          AND ne.idCliente = v.idCliente
                          AND ne.fechaBaja IS NULL
                          AND ne.estado = '${estado}')`;
            [estadoPedidos] = await connection.query<RowDataPacket[]>(`
                SELECT v.id AS idVenta, ${neVigente(EstadoVenta.APROBADA)} AS neAprobada
                FROM ventas v
                WHERE v.fechaBaja IS NULL
                  AND v.idProceso = ${IdProceso.PEDIDO}
                  AND v.fechaEntrega >= ? AND v.fechaEntrega < ?
                  AND (v.estado IN ('${EstadoVenta.APROBADO}', '${EstadoVenta.ASOCIADO}')
                       OR (v.estado = '${EstadoVenta.RELACIONADO}' AND NOT ${neVigente(EstadoVenta.FACTURADA)}))
            `, [desde, hasta]);
        } finally {
            connection.release();
        }

        const flags = new Map<number, boolean>(estadoPedidos.map(r => [Number(r.idVenta), !!r.neAprobada]));

        // Orden del informe: fecha de entrega ascendente (después fecha de carga e id).
        const documentos = (await this.ObtenerReportePreFacturacion(base))
            .filter(d => flags.has(Number(d.idVenta)))
            .sort((a, b) => moment(a.fechaEntrega).valueOf() - moment(b.fechaEntrega).valueOf()
                         || moment(a.fecha).valueOf() - moment(b.fecha).valueOf()
                         || Number(a.idVenta) - Number(b.idVenta));

        const detalleCompleto = await this.ObtenerDetallePreFacturacion(base);
        const detalle = {
            productos: detalleCompleto.productos.filter(l => flags.has(Number(l.idVenta))),
            servicios: detalleCompleto.servicios.filter(l => flags.has(Number(l.idVenta))),
        };

        // --- Cruce contra stock ---
        const idsProducto = [...new Set(detalle.productos
            .filter(l => l.tipoItem === 'Prenda' && l.idProducto)
            .map(l => Number(l.idProducto)))];
        const stock = await ProductosRepo.ObtenerStockDisponibleLote(idsProducto);

        // Línea de talles de cada prenda (para leer las columnas de talle del detalle).
        detalle.productos.forEach(l => { l.lineaTalle = stock.get(Number(l.idProducto))?.lineaTalle ?? ''; });

        const restante = new Map<string, number>();
        const sinStock: any[] = [];
        const pedidosSinStock = new Set<number>();
        const lineasPorPedido = new Map<number, any[]>();
        detalle.productos.filter(l => l.tipoItem === 'Prenda').forEach(l => {
            const lista = lineasPorPedido.get(Number(l.idVenta)) ?? [];
            lista.push(l);
            lineasPorPedido.set(Number(l.idVenta), lista);
        });

        for (const doc of documentos) {
            if (flags.get(Number(doc.idVenta))) continue; // NE aprobada: ya reservado
            for (const l of lineasPorPedido.get(Number(doc.idVenta)) ?? []) {
                const info = stock.get(Number(l.idProducto));
                for (let i = 0; i < 10; i++) {
                    const pedido = Number(l[`t${i + 1}`]) || 0;
                    if (pedido <= 0) continue;
                    const talle = info?.talles[i] ?? `T${i + 1}`;
                    const clave = `${l.idProducto}|${talle}`;
                    const disponible = restante.get(clave) ?? (info?.disponible[talle] ?? 0);
                    const falta = Math.max(0, pedido - disponible);
                    restante.set(clave, Math.max(0, disponible - pedido));
                    if (falta > 0) {
                        pedidosSinStock.add(Number(doc.idVenta));
                        sinStock.push({
                            idVenta: Number(doc.idVenta), fechaEntrega: doc.fechaEntrega, nroProceso: doc.nroProceso,
                            cliente: doc.cliente, codigo: l.codigo, articulo: l.articulo, color: l.color,
                            talle, pedido, disponible, falta,
                        });
                    }
                }
            }
        }
        documentos.forEach(d => { d.sinStock = pedidosSinStock.has(Number(d.idVenta)); });

        return { documentos, detalle, sinStock };
    }
    //#endregion

    //#endregion

    //#region OBTENER
    async Obtener(filtros:any){
        const connection = await db.getConnection();

        try {
            //Obtengo la query segun los filtros
            let queryRegistros = await ObtenerQuery(filtros,false);
            let queryTotal = await ObtenerQuery(filtros,true);

            //Obtengo la lista de registros y el total
            const [rows] = await connection.query(queryRegistros);
            const resultado = await connection.query(queryTotal);
            const ventas:Venta[] = [];
           
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];
                    ventas.push(await this.CompletarObjeto(connection, row));
                  }
            }
            
            return {total:resultado[0][0].total, registros:ventas};

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerVenta(idVenta, desdeCuenta:boolean = false){
        const connection = await db.getConnection();

        try {
            let queryRegistros = await ObtenerQuery({idVenta, desdeCuenta},false);

            const rows = await connection.query(queryRegistros);
            return await this.CompletarObjeto(connection, rows[0][0]);
        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

     async ObtenerVentasCliente(data:any){
        const connection = await db.getConnection();

        try {
            let queryRegistros = await ObtenerQuery(
                {
                    cliente: data.idCliente,
                    tipo: 'pre',
                    nroEditando: data.nroEditando,
                    soloAbiertas: true
                },
                false);

            //Obtengo la lista de registros y el total
            const [rows] = await connection.query(queryRegistros);

            const ventas:Venta[] = [];
           
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];
                    ventas.push(await this.CompletarObjeto(connection, row));
                  }
            }

            return ventas;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Facturas de adelanto que se pueden vincular a una NE de este cliente (ver ventasAdelantos.ts).
    async ObtenerAdelantosDisponibles(idCliente: number, idNE?: number){
        const connection = await db.getConnection();
        try {
            return await AdelantosDisponibles(connection, idCliente, idNE);
        } finally {
            connection.release();
        }
    }

    async CompletarObjeto(connection, row){
        let venta:Venta = new Venta();
        venta.id = row['id'];
        venta.idProceso = row['idProceso'];
        venta.idCaja = row['idCaja'];
        venta.proceso = row['proceso'];
        venta.nroProceso = row['nroProceso'];
        venta.idPunto = row['idPunto'];
        venta.punto = row['punto'];
        venta.fecha = moment(row['fecha']).toDate();
        venta.hora = row['hora'];
        venta.fechaEntrega = row['fechaEntrega'] ? moment(row['fechaEntrega']).toDate() : undefined;
        venta.fechaVencimiento = row['fechaVencimiento'] ? moment(row['fechaVencimiento']).toDate() : undefined;
        venta.usuarioAprobacion = row['usuarioAprobacion'] ?? undefined;
        venta.fechaAprobacion = row['fechaAprobacion'] ? moment(row['fechaAprobacion']).toDate() : undefined;
        venta.usuarioModificacion = row['usuarioModificacion'] ?? undefined;
        venta.fechaModificacion = row['fechaModificacion'] ? moment(row['fechaModificacion']).toDate() : undefined;
        venta.modificadaRespectoOrigen = row['modificadaRespectoOrigen'] == 1;
        venta.diferenciasOrigen = row['diferenciasOrigen'] ?? undefined;
        venta.idListaPrecio = row['idLista'];
        venta.idEmpresa = row['idEmpresa'];
        venta.empresa = row['empresa'];
        venta.idTipoComprobante = row['idTComprobante'];
        venta.tipoComprobante = row['tipoComprobante'];
        venta.idTipoDescuento = row['idTDescuento'];
        venta.tipoDescuento = row['tipoDescuento'];
        venta.descuento = parseFloat(row['descuento']);
        venta.codPromocion = row['codPromocion'];
        venta.redondeo = parseFloat(row['redondeo']);
        venta.total = parseFloat(row['total']);
        venta.nroRelacionado = parseFloat(row['nroRelacionado']);
        venta.tipoRelacionado = row['tipoRelacionado'];
        venta.estado = row['estado'];
        venta.observacion = row['observacion'];
        venta.motivoEntrega = row['motivoEntrega'];
        venta.sinMovimientoStock = row['sinMovimientoStock'] == 1;
        venta.impaga = row['impaga'];
        // Regularizacion correlatividad ARCA (sep-2026, ver migracion 20260922120000):
        // viaja en el mismo SELECT v.* pero CompletarObjeto() arma el objeto Venta a mano
        // campo por campo, no reenvia columnas nuevas de ventas por si solas - sin esta
        // linea el flag quedaba en la fila cruda de MySQL pero nunca llegaba al front (bug
        // real encontrado en testing: el chip no aparecia con la columna ya en 1 en la DB).
        venta.regularizacionArca = !!row['regularizacionArca'];
        venta.entregado = parseFloat(row['entregado'] ?? 0);
        venta.deuda = parseFloat(row['deuda']) ?? 0;
        venta.ajuste = parseFloat(row['ajusteTransf']) ?? 0;

        venta.cliente = new Cliente();
        venta.cliente.id = row['idCliente'];
        venta.cliente.nombre = row['nombre'];
        venta.cliente.razonSocial = row['razonSocial'];
        venta.cliente.idCondicionIva = row['idCondIva'];
        venta.cliente.condicionIva = row['condicionIva'];
        venta.cliente.idTipoDocumento = row['idTipoDocumento'];
        venta.cliente.documento = row['documento'];
        venta.cliente.idCategoria = row['idCategoria'];

        venta.pagos = await ObtenerPagosVenta(connection, venta.id!);
        venta.servicios = await ObtenerServiciosVenta(connection, venta.id!);
        venta.productos = await ObtenerProductosVenta(connection, venta.id!, venta.idProceso!);
        venta.factura = await ObtenerFacturaVenta(connection, venta.id!);
        // Nota de Empaque: facturas de adelanto vinculadas (oct-2026, ver ventasAdelantos.ts).
        if (venta.idProceso === IdProceso.NOTA_EMPAQUE) venta.adelantos = await AdelantosDeNE(connection, venta.id!);
        // Factura final de una NE con adelantos (F3): los trae para mostrar "Adelanto s/ Fact. ..." en el resumen.
        else if ((venta.idProceso === IdProceso.FACTURA || venta.idProceso === IdProceso.COTIZACION) && venta.tipoRelacionado === TipoRelacionado.NOTA_EMPAQUE && venta.nroRelacionado) {
            const adelantosFinal = await AdelantosDeNEPorNro(connection, venta.nroRelacionado);
            if (adelantosFinal.length > 0) venta.adelantos = adelantosFinal;
        }
        // Entrega sin cargo / Obsequio: sus "notas" son las Devoluciones de entrega (proceso 9) o de obsequio
        // (proceso 11), comprobante 99.
        const esEntregaSC = esProcesoSinCargo(venta.idProceso);
        const idProcesoDevolucion = venta.idProceso === IdProceso.OBSEQUIO ? IdProceso.DEVOLUCION_OBSEQUIO : IdProceso.DEVOLUCION_ENTREGA;
        venta.notas = await ObtenerNotasVenta(connection, venta.nroProceso!, venta.proceso!, esEntregaSC ? idProcesoDevolucion : IdProceso.NOTA_CREDITO);
        venta.cantidadesAcreditadas = await ObtenerCantidadesAcreditadas(connection, venta.nroProceso!, venta.proceso!);
        // Las devoluciones de una ESC son internas (comprobante 99, sin ARCA): viajan por el bucket
        // "interno" para que el diálogo de notas del front funcione sin ramas especiales de cálculo.
        venta.cantidadesAcreditadasInterna = esEntregaSC
            ? await ObtenerCantidadesAcreditadasPorTipo(connection, venta.nroProceso!, venta.proceso!, [TipoComprobante.COTIZACION], idProcesoDevolucion)
            : await ObtenerCantidadesAcreditadasInterna(connection, venta.nroProceso!, venta.proceso!);
        return venta;
    }

    async ObtenerProximoNroProceso(idProceso){
        const connection = await db.getConnection();

        try {
            return ObtenerProximoNroProceso(connection, idProceso);
        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async VerificarNroNotaEmpaque(nroNota){
        const connection = await db.getConnection();

        try {
            // Solo debe poder facturarse una Nota de Empaque ya validada (Aprobada):
            // en Pendiente todavía no pasó el control manual, y en Asociada/Facturada
            // ya fue usada por otro proceso o ya se facturó.
            const rows = await connection.query(
                `SELECT id FROM ventas WHERE idProceso = ${IdProceso.NOTA_EMPAQUE} AND nroProceso = ? AND estado = '${EstadoVenta.APROBADA}' ORDER BY id DESC LIMIT 1`,
                nroNota
            );
            if(rows[0][0] == undefined) return null;
            connection.release();

            return this.ObtenerVenta(rows[0][0].id);

        } catch (error) {
            connection.release();
            throw error; 
        }

    }
    //#endregion

    //#region ABM
    // F4.1 - HANDOFF blindaje facturacion y logs. Cuerpo de Agregar extraido a una
    // funcion que recibe una conexion YA ABIERTA (sin beginTransaction/commit/release),
    // para que /ventas/emitir pueda correrlo dentro de su propia transaccion (junto con
    // el pedido de CAE) sin duplicar logica. Agregar() sigue siendo el wrapper publico
    // que usan Presupuestos/Pedidos/Notas de Empaque/NC X/ND X, sin cambio de
    // comportamiento - ver diff, el cuerpo movido es identico.
    // `facturando` (F4.1): senal explicita de si esta venta va a llevar factura,
    // para el descuento de stock de abajo. Default = !!venta.factura preserva EXACTO
    // el comportamiento de siempre para Agregar()/Cotizacion/NC X (venta.factura ya
    // viene seteado cuando llega aca). /ventas/emitir (F4.1) pasa `true` explicito
    // porque ahi la venta se persiste ANTES de que ARCA apruebe el CAE - venta.factura
    // todavia no existe en ese punto, pero el stock se tiene que descontar igual.
    private async AgregarBody(connection: PoolConnection, venta:Venta, usuario: string, facturando: boolean = !!venta.factura, permitirNegativo: boolean = false): Promise<string> {
        // Factura sin movimiento de stock (dic-2026): permiso y forma validados acá, en el cuerpo compartido, para
        // cubrir también un POST armado a mano. En Regularizar (permitirNegativo) NO se valida el permiso: el CAE
        // ya es real y tiene que quedar registrado pase lo que pase (mismo criterio que las reservas de stock).
        if (!permitirNegativo) {
            const errorSinStock = await ValidarSinMovimientoStock(connection, venta, usuario);
            if (errorSinStock) throw new AppError(CodigoError.VALIDACION, errorSinStock, 409, { modulo: 'VentasRepository', metodo: 'AgregarBody' });
        }
        // No mueve stock ni valida reservas: la factura marcada, y la NC cuya factura original lo estaba (nunca
        // descontó, entonces la NC tampoco puede devolver).
        const noMueveStock = (AdmiteSinMovimientoStock(venta) && !!venta.sinMovimientoStock)
            || await NotaCreditoSobreFacturaSinStock(connection, venta);
        // Entrega sin cargo: validación estructural y campos forzados acá (y no solo en Agregar)
        // para cubrir TODOS los caminos que llegan a AgregarBody, incluso un POST armado a mano.
        if (esProcesoSinCargo(venta.idProceso)) {
            NormalizarEntregaSinCargo(venta);
            if (venta.idProceso === IdProceso.ENTREGA_SIN_CARGO) {
                // Dic-2026: solo clientes Embajador / Acuerdo. La categoría se lee de la base, no del front.
                await ValidarCategoriaClienteEntregaSinCargo(connection, venta);
            } else {
                // Obsequio: cualquier cliente, pero con cliente, NE y observación obligatorios.
                ValidarObsequio(venta);
            }
        }
        // Devolución de entrega: valida contra la ESC (con lock de su fila, dentro de la transacción) y
        // fuerza los campos; ver ValidarYNormalizarDevolucionEntrega.
        if (esDevolucionSinCargo(venta.idProceso)) await ValidarYNormalizarDevolucionEntrega(connection, venta);
        // Nota de Empaque armada desde un Pedido (nov-2026): se valida acá, dentro de la transacción y con
        // lock sobre el Pedido, para que dos NE simultáneas no tomen el mismo Pedido.
        if (venta.idProceso === IdProceso.NOTA_EMPAQUE) {
            const errorPedido = await ValidarNotaEmpaqueDesdePedido(connection, venta);
            if (errorPedido)
                throw new AppError(CodigoError.VALIDACION, errorPedido, 409, { modulo: 'VentasRepository', metodo: 'AgregarBody', nroRelacionado: venta.nroRelacionado });
        }
        // Obtenemos el proximo nro de venta e insertamos, con reintento si choca
        // contra UNIQUE(idProceso, nroProceso). El FOR UPDATE de abajo debería
        // alcanzar solo para serializar guardados concurrentes, pero en
        // producción se siguieron viendo nroProceso duplicados incluso con ese
        // lock puesto (causa de fondo todavía no identificada - ago-2026, ver
        // memoria pedidos-nroproceso-duplicados). Este reintento es la red de
        // seguridad real: no importa por qué se calculó mal el número, la base
        // lo rechaza (ER_DUP_ENTRY) y acá se recalcula contra el estado actual
        // en vez de dejar que el duplicado se guarde en silencio.
        const consulta = " INSERT INTO ventas(idCaja,idProceso,nroProceso,idPunto,fecha,hora,idCliente,idLista,idEmpresa,idTComprobante,idTDescuento,descuento,codPromocion,redondeo,total,nroRelacionado,tipoRelacionado,estado,impaga,ajusteTransf,observacion,fechaEntrega,fechaVencimiento,usuarioAlta,motivoEntrega,sinMovimientoStock) " +
                         " VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?,?,?,?,?,?,?,?) ";

        const fechaVencimiento = await ObtenerFechaVencimiento(connection, venta.idProceso, venta.cliente?.id, venta.fecha);

        let resultado: ResultSetHeader;
        let intentos = 0;
        while (true) {
            venta.nroProceso = await ObtenerProximoNroProceso(connection, venta.idProceso);
            // usuarioAlta: quién CREÓ la venta (§7.a del handoff) - toma el mismo
            // `usuario` que ya llega por parámetro para los movimientos de fondos, NO
            // se vuelve a setear en Modificar().
            const parametros = [venta.idCaja,venta.idProceso, venta.nroProceso, venta.idPunto, moment(venta.fecha).format('YYYY-MM-DD'), moment().format('HH:mm'), venta.cliente?.id, venta.idListaPrecio, venta.idEmpresa, venta.idTipoComprobante, venta.idTipoDescuento, venta.descuento, venta.codPromocion, venta.redondeo, venta.total, venta.nroRelacionado, venta.tipoRelacionado, venta.estado, venta.impaga, venta.ajuste, venta.observacion ?? null, venta.fechaEntrega ? moment(venta.fechaEntrega).format('YYYY-MM-DD') : null, fechaVencimiento, usuario ?? null, venta.motivoEntrega ?? null, venta.sinMovimientoStock ? 1 : 0];

            try {
                [resultado] = await connection.query<ResultSetHeader>(consulta, parametros);
                break;
            } catch (errorInsert: any) {
                intentos++;
                // Log explícito (no silencioso) para poder cruzar timestamp/usuario
                // la próxima vez que esto dispare - ver memoria pedidos-nroproceso-duplicados.
                if (errorInsert.code === 'ER_DUP_ENTRY' && intentos < 5) {
                    console.warn(`[nroProceso duplicado] idProceso=${venta.idProceso} nroProceso=${venta.nroProceso} chocó contra UNIQUE, reintento ${intentos}/5`);
                    continue;
                }
                throw errorInsert;
            }
        }
        venta.id =  resultado!.insertId;

        //Actualizamos el estado del relacionado (Presupuesto/Pedido/Nota de Empaque)
        await ActualizarEstadoRelacionado(connection, venta);

        // Adelantos facturados vinculados a la Nota de Empaque (oct-2026, ver ventasAdelantos.ts)
        if (venta.idProceso === IdProceso.NOTA_EMPAQUE) await GuardarAdelantosNE(connection, venta, usuario);

        //insertamos los datos del pago de la venta
        const usuarioActivo = usuario;
        let pagosProcesados = [...(venta.pagos || [])];

        if(venta.idProceso === IdProceso.NOTA_CREDITO)
        {
            await this.RegistrarMovimientoNotaCredito(connection, pagosProcesados, venta, usuarioActivo);
        }else{
            // El recibo, los pagos y el movimiento de fondo se generan cuando llegan
            // pagos reales (venta.pagos con longitud > 0), sin importar si la venta
            // tiene un comprobante fiscal (venta.factura) o es un Ticket X/Cotización
            // (idTComprobante = SIN_COMPROBANTE). ProcesarCobroVenta ya contempla el
            // caso sin factura (usa ptoVenta 9999 como fallback). Antes se exigía
            // venta.factura también, lo que hacía que toda venta cobrada sin factura
            // AFIP (Cotizaciones, Pedidos/Notas de Empaque cerrados con Ticket X)
            // perdiera silenciosamente el pago: no se guardaba ventas_pagos, no había
            // recibo ni movimiento de fondo. Si se guarda pendiente de facturar (sin
            // pagos todavía), los pagos quedan solo como intención del front y se
            // procesan recién en Modificar cuando lleguen los pagos reales.
            //
            // Restringido a procesos facturables: Factura(1)/Cotización(2)/Nota de
            // Débito(4). Presupuesto(5)/Pedido(6)/Nota de Empaque(7) no son ventas
            // confirmadas todavía: el front les arma igual una línea "Cuenta Corriente"
            // por el saldo pendiente cuando no tienen formulario de pago (ver
            // getSaldoPendiente/pagoCompleto en addmod-ventas), y sin este filtro esa
            // línea fantasma terminaría generando un cobro real sobre un documento que
            // todavía puede no convertirse nunca en venta.
            const esProcesoFacturable = [IdProceso.FACTURA, IdProceso.COTIZACION, IdProceso.NOTA_DEBITO].includes(venta.idProceso!);
            if (esProcesoFacturable && pagosProcesados.length > 0) {
                await this.ProcesarCobroVenta(connection, venta, pagosProcesados, usuarioActivo);
            }
        }


        // Reservas de stock (oct-2026): antes de descontar, se valida que el stock no esté reservado
        // por una NE Aprobada de otro cliente. Mismas condiciones que el descuento de abajo; no
        // corre en Regularizar (permitirNegativo): un CAE ya emitido manda sobre el stock. Si la venta
        // sale de una NE, solo se exige disponible por el excedente sobre lo que ese documento
        // ya tenía reservado (ver ValidarDisponibleReservas).
        const descuentaStockAhora = facturando
            || (venta.idProceso == IdProceso.COTIZACION && venta.estado == EstadoVenta.FINALIZADA)
            || esProcesoSinCargo(venta.idProceso);
        const esMovimientoDeEntrada = venta.idProceso === IdProceso.NOTA_CREDITO || esDevolucionSinCargo(venta.idProceso);
        if (!permitirNegativo && descuentaStockAhora && !esMovimientoDeEntrada && !noMueveStock && venta.productos?.length) {
            const origenReserva = await ProductosRepo.ObtenerIdOrigenReserva(connection, venta.nroRelacionado, venta.tipoRelacionado);
            await ProductosRepo.ValidarDisponibleReservas(connection, venta.productos, { excluirVenta: venta.id, origenReserva });
        }

        //insertamos los productos de la venta
        if(venta.productos){
            for (const element of venta.productos) {
                element.idVenta = venta.id;
                await InsertProductoVenta(connection, element, true); // Agregar: venta nueva, resuelve costo
                const finalizandoCotizacion = venta.idProceso == IdProceso.COTIZACION && venta.estado == EstadoVenta.FINALIZADA;
                // La Entrega sin cargo descuenta stock como una Cotización finalizada (mercadería que sale).
                const entregandoSinCargo = esProcesoSinCargo(venta.idProceso);

                // Signo del movimiento de stock atado a idProceso, no a un flag aparte:
                // una Nota de Crédito SIEMPRE devuelve stock (venga del flujo clásico
                // desde listado-ventas/notas-venta.component, o de una NC libre cargada
                // directo). Antes esto dependía de un booleano "desdeNotas" pasado a mano
                // por cada caller, señal redundante con idProceso que podía desincronizarse
                // (una NC creada desde otro flujo sin pasar el flag no devolvía stock).
                // Nota de Débito X (nota-debito-x.component.ts, idProceso=NOTA_DEBITO):
                // decisión de diseño (jul-2026) - NUNCA descuenta stock, a diferencia
                // de la NC X que sí puede devolver stock real. La ND X solo registra un
                // cargo monetario (ej. "CARGO POR DEPÓSITO") y siempre viaja con
                // productos=[], así que este loop no se ejecuta para ella - no hace
                // falta una rama explícita acá. Si en el futuro aparece un caso real de
                // ND con mercadería asociada, es una decisión de negocio aparte (evaluar
                // ahí si conviene simetría total con NC, ej. resta de stock).
                // Un ítem no catalogado (tipoItem = PRESUPUESTO) NUNCA mueve stock: su
                // idProducto no existe en `productos`/`talles_producto`, y no tiene
                // talles ni línea de talle. Sin este gate, ActualizarInventario llamaba
                // a ObtenerLineaDeTalle(null) -> devuelve undefined -> TypeError al leer
                // lineaTalle.talles -> rollback de toda la transacción. Como el CAE se
                // pide a AFIP ANTES de guardar (ver comentario en Guardar(),
                // addmod-ventas), eso dejaba un comprobante fiscal emitido y sin registro
                // en el sistema. Confirmado por diagnóstico (ago-2026) que nunca llegó a
                // pasar en producción sólo porque nadie facturó un presupuesto todavía.
                if(element.tipoItem === TipoItemVenta.PRESUPUESTO) continue;

                // Factura sin movimiento de stock (o su NC): la línea se guarda pero el inventario no se toca.
                if(noMueveStock) continue;

                if(venta.idProceso === IdProceso.NOTA_CREDITO || esDevolucionSinCargo(venta.idProceso)){
                    await ProductosRepo.ActualizarInventario(connection, element, "+");
                }else{
                    if(facturando || finalizandoCotizacion || entregandoSinCargo)
                        await ProductosRepo.ActualizarInventario(connection, element, "-", permitirNegativo);
                }
            }
        }
     
        //insertamos los servicios de la venta
        if(venta.servicios){
            for (const element of venta.servicios) {
                element.idVenta = venta.id;
                await InsertServicioVenta(connection, element);
            }
        }

        // Registro de diferencias de la NE contra su Pedido/Presupuesto de origen (dic-2026).
        await RegistrarDiferenciasOrigen(connection, venta);

        //insertamos los datos de la factura de la venta
        if(venta.factura){
            venta.factura.idVenta = venta.id;
            await InsertFacturaVenta(connection, venta.factura, venta.idEmpresa!);

            // F3.3 - HANDOFF blindaje facturacion y logs. /facturar todavia no conoce
            // idVenta (se genera aca, en Agregar/Modificar); si vino un idEmision
            // (respuesta de FacturacionServ.Facturar) se vincula la fila fe_emisiones
            // con esta venta, DENTRO de la misma transaccion (ver comentario de
            // FeEmisionesRepo.VincularVenta - si esta transaccion hace rollback, el
            // vinculo tiene que revertirse con ella).
            if (venta.factura.idEmision) {
                await FeEmisionesRepo.VincularVenta(connection, venta.factura.idEmision, venta.id!);
            }
        }

        return venta.id.toString();
    }

    async Agregar(venta:Venta, usuario: string): Promise<string>{
        const connection = await db.getConnection();

        // Fecha de entrega obligatoria en Pedido y Nota de Empaque (nov-2026): el front la exige, pero esa
        // validación es cosmética - esta es la real (cubre también "Pasar a NE" y POSTs armados a mano).
        const errorFechaEntrega = ValidarFechaEntregaObligatoria(venta) ?? ValidarDatosFacturacionNotaEmpaque(venta);
        if (errorFechaEntrega) {
            connection.release();
            throw new AppError(CodigoError.VALIDACION, errorFechaEntrega, 400, { modulo: 'VentasRepository', metodo: 'Agregar' });
        }

        // Un Presupuesto facturado es una conversión FIEL: las líneas no se pueden tocar
        // (decisión de negocio, ago-2026). El front bloquea la grilla, pero ese bloqueo es
        // cosmético - cualquiera puede armar el POST a mano. Esta es la validación real.
        // Va ANTES de abrir la transacción, mismo patrón de retorno de string que usa
        // proveedoresRepository.Agregar para los errores de validación.
        // Misma idea para una Nota de Empaque (oct-2026): se factura tal cual fue aprobada.
        const errorPresupuesto = await ValidarFacturacionDePresupuesto(connection, venta)
            ?? await ValidarFacturacionDeNotaEmpaque(connection, venta)
            ?? await ValidarFacturacionDePedido(connection, venta)
            ?? await ValidarNotaCreditoSobreAdelanto(connection, venta)
            ?? await ValidarMotivoSinProductos(connection, venta)
            ?? await ValidarLineasSinProductos(venta)
            ?? await ValidarPermisoSinProductos(connection, venta, usuario)
            ?? await ValidarSinMovimientoStock(connection, venta, usuario);
        if (errorPresupuesto) {
            connection.release();
            // Se lanza (antes se devolvía el texto con HTTP 200): el front tomaba el string como
            // un id válido y mostraba "agregado correctamente" sin que se hubiera guardado nada.
            throw new AppError(CodigoError.VALIDACION, errorPresupuesto, 409, { modulo: 'VentasRepository', metodo: 'Agregar' });
        }

        try {
            //Iniciamos una transaccion
            await connection.beginTransaction();
            const resultado = await this.AgregarBody(connection, venta, usuario);
            //Mandamos la transaccion
            await connection.commit();
            return resultado;

        } catch (error:any) {
            //Si ocurre un error volvemos todo para atras
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }

    // Genera el recibo, los ventas_pagos y el movimiento de fondo de una venta ya facturada.
    // Solo debe invocarse cuando venta.factura está presente (ver Agregar/Modificar).
    async ProcesarCobroVenta(connection, venta, pagosProcesados, usuarioActivo) {
        // Resolver el tipo real de cada método por su fila en metodos_pago: NO asumir
        // por id numérico. metodos_pago está scopeado por empresa (cada empresa tiene su
        // propia fila para "Cuenta Corriente"/"Saldo a Favor", con ids distintos), así que
        // comparar contra un id fijo (12/13, válidos solo para la empresa 1) rompe la
        // detección para el resto de las empresas. Bug real: recibos indebidos en Venta
        // #87 (empresa 6) y #98 (empresa 5), corregido 07/2026.
        for (const pago of pagosProcesados) {
            const { tipo } = await GetMetodoPago(connection, pago.idMetodo);
            pago.tipo = tipo;
        }

        const totalPagado = pagosProcesados
                            .filter(p => p.tipo !== 'CUENTA_CORRIENTE')
                            .reduce((acc, p) => acc + (p.monto || 0), 0);

        const ptoVenta = venta.factura ? venta.factura.ptoVenta : 9999;

        let idRecibo;
        if(totalPagado > 0){
            idRecibo = await InsertRecibo(connection, {
                idCliente: venta.cliente?.id,
                ptoVenta,
                total: totalPagado
            });
        }

        for (const pago of pagosProcesados) {
            pago.idVenta = venta.id;
            pago.idRecibo = pago.tipo === 'CUENTA_CORRIENTE' ? null : idRecibo;
            // CC: sin recibo, pero se guarda el monto real para el reporte acumulado.
            // El movimiento de fondo se skipea en RegistrarMovimientosVenta.

            pago.idVentaPago = await InsertPagoVenta(connection, pago);
        }

        //Insertamos el movimiento en el saldo
        await this.RegistrarMovimientosVenta(connection, {
            ...venta,
            pagos: pagosProcesados
        }, usuarioActivo);

        return idRecibo;
    }

    async RegistrarMovimientosVenta(connection, venta, usuario) {
        const TIPOS_VALOR = ['CHEQUE', 'CREDITO'];

        // Obtener el fondo VA una sola vez si hay pagos que lo requieran
        const tieneValores = venta.pagos.some(p => TIPOS_VALOR.includes(p.tipo));
        const idFondoValores = tieneValores ? await GetIdFondoValoresAcreditar(connection) : null;

        for (const pago of venta.pagos) {

            const { idFondo: idFondoReal, tipo } = await GetMetodoPago(connection, pago.idMetodo);

            // CC no genera movimiento de fondo (la deuda se gestiona por cuenta corriente).
            // Comparación por tipo, no por id (ver comentario en ProcesarCobroVenta).
            if (tipo === 'CUENTA_CORRIENTE') continue;

            const esSaldoAFavor = tipo === 'SALDO_FAVOR';
            const esValorAcreditar = TIPOS_VALOR.includes(tipo);

            if (esValorAcreditar) {
                // El INGRESO cae en "Valores a Acreditar", no en el fondo real
                await InsertMovimientoFondo(connection, {
                    idCaja: venta.idCaja,
                    idFondo: idFondoValores,
                    tipo: 'INGRESO',
                    origen: 'VENTA',
                    idReferencia: venta.id,
                    monto: pago.monto,
                    descripcion: `Venta #${venta.id} - ${tipo} pendiente`,
                    usuario,
                    idEmpresa: venta.idEmpresa
                });

                // Registrar el valor en tránsito
                const idValor = await InsertValorAcreditar(connection, {
                    idEmpresa: venta.idEmpresa,
                    idVentaPago: pago.idVentaPago,
                    tipo: tipo === 'CREDITO' ? 'TARJETA_CREDITO' : 'CHEQUE',
                    monto: pago.monto,
                    // CRÉDITO: el fondo destino es el banco real del método
                    // CHEQUE: null, se elige al momento de acreditar
                    idFondoDestino: tipo === 'CREDITO' ? idFondoReal : null,
                    usuarioAlta: usuario
                });

                // Detalle extra solo para cheque
                if (tipo === 'CHEQUE' && pago.cheque) {
                    await InsertCheque(connection, idValor, pago.cheque);
                }

            } else {
                // Comportamiento original
                await InsertMovimientoFondo(connection, {
                    idCaja: venta.idCaja,
                    idFondo: idFondoReal,
                    tipo: esSaldoAFavor ? 'EGRESO' : 'INGRESO',
                    origen: 'VENTA',
                    idReferencia: venta.id,
                    monto: pago.monto,
                    descripcion: `Venta #${venta.id} - ${pago.metodo}`,
                    usuario,
                    idEmpresa: venta.idEmpresa
                });
            }
        }
    }

    // devuelveDinero: reservado para el día que se necesite soportar la devolución real
    // de plata al cliente (reintegro por caja/banco). Hoy no se usa: la política vigente
    // es que la NC NUNCA implica devolución real, el importe siempre queda como saldo a
    // favor del cliente para usar en una próxima venta. Si en el futuro hace falta, acá
    // habría que bifurcar y restaurar la lógica de EGRESO real / RECHAZADO de
    // valores_acreditar que existía antes de este cambio (ver historial de git).
    async RegistrarMovimientoNotaCredito(connection, pagosOriginales, notaCredito, usuario, devuelveDinero: boolean = false) {
        // Regularización de correlatividad ARCA (sep-2026, ver migración
        // 20260922120000_add_regularizacionarca_ventas). HISTORICO: esta función tuvo acá
        // un gate que, para una venta con `regularizacionArca=1`, evitaba que su NC generara
        // saldo a favor (pensado para el Incidente B - comprobantes backfilleados sin cobro
        // real detrás). Se sacó (sep-2026, HANDOFF blindaje facturacion y logs F4.3): esa
        // misma columna se reutiliza ahora también para las ventas regularizadas vía
        // "Pendientes fiscales" (Regularizar), que SÍ tuvieron un cobro real - a esas su NC
        // debe generar saldo a favor como cualquier otra. Confirmado con el cliente que no
        // quedan ventas del Incidente B original pendientes de recibir una NC futura, así que
        // `regularizacionArca` pasa a ser puramente informativo (tag en listado-ventas), sin
        // ningún efecto sobre el movimiento de la NC.

        // NC libre (cargada directo, sin una venta de origen de la que prorratear
        // métodos de pago, ej. desde una pantalla de NC standalone): no hay nada
        // que prorratear, se registra una única línea por el total con el método
        // "Saldo a Favor" de la empresa (mismo criterio de resolución por tipo,
        // no por id fijo, que ya usa GetIdFondoCuentaCorriente en cuentasRepository -
        // metodos_pago está scopeado por empresa).
        if (!pagosOriginales || pagosOriginales.length === 0) {
            const idMetodoSaldoFavor = await GetIdMetodoSaldoAFavor(connection, notaCredito.idEmpresa);

            await InsertPagoVenta(connection, {
                idVenta: notaCredito.id,
                idMetodo: idMetodoSaldoFavor,
                idRecibo: null,
                monto: notaCredito.total
            });
        } else {
            const totalOriginal = pagosOriginales.reduce(
                (acc, p) => acc + Number(p.monto),
                0
            );

            let acumulado = 0;

            // Registramos el detalle proporcional por método de pago original, solo a
            // efectos informativos/reporte (no implica ningún movimiento real de fondo,
            // porque no se devuelve plata: el importe se acredita entero al cliente).
            for (let i = 0; i < pagosOriginales.length; i++) {
                const pago = pagosOriginales[i];

                const proporcion = Number(pago.monto) / totalOriginal;

                let montoMovimiento =
                    i === pagosOriginales.length - 1
                        ? notaCredito.total - acumulado
                        : Number(
                            (notaCredito.total * proporcion).toFixed(2)
                        );

                acumulado += montoMovimiento;

                // Registrar el pago proporcional en ventas_pagos para que aparezca
                // en el reporte acumulado (con monto positivo; la query lo negará por idProceso=3)
                await InsertPagoVenta(connection, {
                    idVenta: notaCredito.id,
                    idMetodo: pago.idMetodo,
                    idRecibo: null,
                    monto: montoMovimiento
                });
            }
        }

        // Notas de crédito: nunca generan recibo (mismo criterio que Modificar,
        // ver comentario ahí). La propia NC ya representa el saldo a favor por su
        // cuenta (idTComprobante IN (3,8,13,100) → aparece como línea "A FAVOR" en
        // el extracto y resta en ObtenerSaldoCliente vía el término de ventas).
        // Antes se creaba acá un recibo + pago SALDO_FAVOR "espejo" (mismo
        // mecanismo que usa EntregaDinero cuando no hay venta que cargue el
        // crédito) - pero para una NC sí hay una venta que ya lo carga, así que
        // ese recibo era puro ruido: duplicaba la línea en el extracto (sección
        // RECIBOS del UNION) y duplicaba el ingreso en el fondo virtual "Saldo a
        // Favor" (idFondo=5). Bug real: recibos #53/NC #132, corregido 07/2026.
        // Se mantiene el movimiento de fondo (sí es necesario: es la única forma
        // de que el fondo 5 refleje el saldo a favor generado por esta NC).
        await InsertMovimientoFondo(connection, {
            idCaja: notaCredito.idCaja,
            idFondo: 5,
            tipo: 'INGRESO',
            origen: 'NOTA_CREDITO',
            idReferencia: notaCredito.id,
            monto: notaCredito.total,
            descripcion: `Saldo a favor NC #${notaCredito.id}`,
            usuario,
            idEmpresa: notaCredito.idEmpresa
        });
    }

    // Dar de baja Presupuesto/Pedido/Nota de Empaque (decisión 19/07/2026). A
    // diferencia de DarBajaRecibo (cuentasRepository.ts), acá no hay ninguna
    // cascada que revertir: estos procesos nunca generan movimiento de fondo,
    // recibo, ni descuento de stock (eso solo pasa al facturarse/finalizar una
    // Cotización) - por eso alcanza con marcar fechaBaja. El cálculo de
    // "disponible" de Nota de Empaque (productosRepository.ObtenerStockDisponiblePorProducto)
    // filtra por estado = 'Aprobado' AND fechaBaja IS NULL (corregido sep-2026 - antes
    // NO filtraba nada de esto, así que un Pedido dado de baja o ya facturado seguía
    // reservando stock para siempre y "disponible" daba negativo aunque el stock físico
    // estuviera bien, ver caso producto 827), así que un Pedido dado de baja deja de
    // reservar stock automáticamente, sin tocar nada más.
    async DarBajaVenta(idVenta: number, motivo: string): Promise<void> {
        const motivoLimpio = (motivo || '').trim();
        if (!motivoLimpio) {
            throw { status: 400, message: 'El motivo es obligatorio para dar de baja.' };
        }

        const connection = await db.getConnection();
        try {
            const [[venta]]: any = await connection.query(
                "SELECT idProceso, estado, fechaBaja, idCliente, nroRelacionado, tipoRelacionado FROM ventas WHERE id = ?",
                [idVenta]
            );

            if (!venta) throw { status: 404, message: 'La venta no existe.' };
            if (venta.fechaBaja) throw { status: 400, message: 'Ya fue dada de baja.' };

            if (![IdProceso.PRESUPUESTO, IdProceso.PEDIDO, IdProceso.NOTA_EMPAQUE].includes(venta.idProceso)) {
                throw { status: 400, message: 'Solo se puede dar de baja Presupuestos, Pedidos o Notas de Empaque.' };
            }
            if (!puedeDarseDeBaja(venta.idProceso, venta.estado)) {
                throw { status: 400, message: `No se puede dar de baja: el estado actual ("${venta.estado}") ya no es abierto (fue usado o cerrado por otro documento).` };
            }

            // Baja + liberación de los adelantos vinculados (NE) en la misma transacción: una NE dada
            // de baja ya no consume sus adelantos, quedan disponibles para otra NE.
            await connection.beginTransaction();
            try {
                await connection.query(
                    "UPDATE ventas SET fechaBaja = NOW(), observacion = ? WHERE id = ?",
                    [motivoLimpio, idVenta]
                );
                if (venta.idProceso === IdProceso.NOTA_EMPAQUE)
                    await connection.query("DELETE FROM ventas_adelantos WHERE idNE = ?", [idVenta]);
                // NE armada desde un Pedido (nov-2026): el Pedido vuelve a Aprobado para poder usarse de nuevo.
                // Se filtra por cliente y por estado Relacionado (nroProceso solo no alcanza, hubo duplicados).
                if (venta.idProceso === IdProceso.NOTA_EMPAQUE && venta.tipoRelacionado === TipoRelacionado.PEDIDO && venta.nroRelacionado)
                    await connection.query(
                        "UPDATE ventas SET estado = ? WHERE idProceso = ? AND nroProceso = ? AND idCliente = ? AND estado = ? AND fechaBaja IS NULL",
                        [EstadoVenta.APROBADO, IdProceso.PEDIDO, venta.nroRelacionado, venta.idCliente, EstadoVenta.RELACIONADO]
                    );
                // Pedido o NE armados desde un Presupuesto (nov-2026): el Presupuesto vuelve a Emitido para
                // poder usarse de nuevo. Mismo criterio de filtro que el bloque anterior (cliente + estado Relacionado).
                if ((venta.idProceso === IdProceso.PEDIDO || venta.idProceso === IdProceso.NOTA_EMPAQUE)
                    && venta.tipoRelacionado === TipoRelacionado.PRESUPUESTO && venta.nroRelacionado)
                    await connection.query(
                        "UPDATE ventas SET estado = ? WHERE idProceso = ? AND nroProceso = ? AND idCliente = ? AND estado = ? AND fechaBaja IS NULL",
                        [EstadoVenta.EMITIDO, IdProceso.PRESUPUESTO, venta.nroRelacionado, venta.idCliente, EstadoVenta.RELACIONADO]
                    );
                await connection.commit();
            } catch (e) {
                await connection.rollback();
                throw e;
            }
        } finally {
            connection.release();
        }
    }

    // F4.1 - HANDOFF blindaje facturacion y logs. Mismo patron que AgregarBody: cuerpo
    // extraido para que /ventas/emitir lo corra dentro de su propia transaccion.
    // Modificar() sigue siendo el wrapper publico, sin cambio de comportamiento.
    // Mismo `facturando` que AgregarBody, mismo motivo.
    private async ModificarBody(connection: PoolConnection, venta:Venta, usuario: string, facturando: boolean = !!venta.factura, permitirNegativo: boolean = false): Promise<string> {
        // Factura sin movimiento de stock (dic-2026): mismo criterio que en AgregarBody.
        if (!permitirNegativo) {
            const errorSinStock = await ValidarSinMovimientoStock(connection, venta, usuario);
            if (errorSinStock) throw new AppError(CodigoError.VALIDACION, errorSinStock, 409, { modulo: 'VentasRepository', metodo: 'ModificarBody' });
        }
        const noMueveStock = AdmiteSinMovimientoStock(venta) && !!venta.sinMovimientoStock;
        // Nota de Empaque (oct-2026): solo se modifica en Pendiente/Aprobada y sin baja. El
        // chequeo va acá (backend, con el registro bloqueado dentro de la transacción) y no
        // solo en el front: UpdateVenta escribe `estado` a ciegas, así que reabrir y guardar
        // una NE Asociada/Facturada la devolvía a Pendiente y permitía facturarla otra vez.
        // La fila se lee por id (no por venta.idProceso del payload, que no es confiable).
        // Cuando una Factura/Cotización cierra la NE, el estado de la NE lo cambia
        // ActualizarEstadoRelacionado con un UPDATE directo - no pasa por acá.
        const [filasActuales]: any = await connection.query(
            "SELECT idProceso, estado, fechaBaja FROM ventas WHERE id = ? FOR UPDATE",
            [venta.id]
        );
        const filaActual = filasActuales?.[0];
        // Entrega sin cargo / Devolución de entrega: no se modifican (corregir = Devolución de
        // entrega + ESC nueva, así el stock se mueve por un solo camino y queda auditado). Se
        // chequea la fila guardada Y el payload, para que tampoco se pueda convertir otra venta.
        const esEntrega = (id: any) => esProcesoSinCargo(id) || id === IdProceso.DEVOLUCION_ENTREGA || id === IdProceso.DEVOLUCION_OBSEQUIO;
        if (esEntrega(filaActual?.idProceso) || esEntrega(venta.idProceso)) {
            throw new AppError(
                CodigoError.VALIDACION,
                'Una entrega sin cargo o su devolución no se puede modificar. Para corregirla, emití una devolución de entrega y una nueva entrega.',
                409,
                { modulo: 'VentasRepository', metodo: 'ModificarBody', idVenta: venta.id, idProceso: filaActual?.idProceso }
            );
        }
        if (filaActual?.idProceso === IdProceso.NOTA_EMPAQUE) {
            if (!puedeEditarseNotaEmpaque(filaActual.estado, filaActual.fechaBaja)) {
                throw new AppError(
                    CodigoError.VALIDACION,
                    filaActual.fechaBaja
                        ? 'La nota de empaque fue dada de baja y no se puede modificar.'
                        : `La nota de empaque está ${filaActual.estado} y ya no se puede modificar.`,
                    409,
                    { modulo: 'VentasRepository', metodo: 'ModificarBody', idVenta: venta.id, estado: filaActual.estado }
                );
            }
            // Modificar una NE (incluso una ya Aprobada) la devuelve a Pendiente: hay que
            // volver a controlarla. Se fuerza acá aunque el front ya lo mande.
            venta.estado = EstadoVenta.PENDIENTE;

            // Si la NE sale de un Pedido (nov-2026) sigue siendo una copia fiel de él (ítems y cliente).
            const errorPedido = await ValidarNotaEmpaqueDesdePedido(connection, venta);
            if (errorPedido)
                throw new AppError(CodigoError.VALIDACION, errorPedido, 409, { modulo: 'VentasRepository', metodo: 'ModificarBody', idVenta: venta.id, nroRelacionado: venta.nroRelacionado });
        }

        //Insertamos la venta
        await UpdateVenta(connection,venta);

        // Auditoría de la NE (oct-2026): quién y cuándo la modificó, y se descarta la
        // aprobación anterior (la NE vuelve a Pendiente y hay que re-aprobarla). Va después
        // de UpdateVenta, que no toca estas columnas. Se decide con la fila leída arriba,
        // no con venta.idProceso del payload.
        if (filaActual?.idProceso === IdProceso.NOTA_EMPAQUE) {
            await connection.query(
                "UPDATE ventas SET usuarioModificacion = ?, fechaModificacion = NOW(), usuarioAprobacion = NULL, fechaAprobacion = NULL WHERE id = ?",
                [usuario ?? null, venta.id]
            );
            // Adelantos facturados vinculados a la NE (oct-2026): se reemplazan en la misma transacción.
            await GuardarAdelantosNE(connection, venta, usuario);
        }

        //Actualizamos el estado del relacionado (Presupuesto/Pedido/Nota de Empaque)
        await ActualizarEstadoRelacionado(connection, venta);

        if(venta.idProceso === IdProceso.NOTA_CREDITO){
            // Notas de credito: nunca generan recibo, se mantiene el comportamiento original.
            await connection.query("DELETE FROM ventas_pagos WHERE idVenta = ?", [venta.id]);
            if(venta.pagos){
                for (const element of venta.pagos) {
                    element.idVenta = venta.id;
                    await InsertPagoVenta(connection, element);
                }
            }
        } else if ([IdProceso.FACTURA, IdProceso.COTIZACION, IdProceso.NOTA_DEBITO].includes(venta.idProceso!) && (venta.pagos || []).length > 0) {
            // El recibo/pago/movimiento de fondo se procesa cuando llegan pagos
            // reales, con o sin comprobante fiscal (ver mismo criterio en Agregar).
            // Restringido a procesos facturables (1,2,4): Presupuesto/Pedido/Nota de
            // Empaque no deben generar cobro real todavía (ver comentario en Agregar).
            // Si ya existe un recibo (la venta se cobró en un guardado anterior),
            // se reutiliza en vez de generar uno nuevo y no se vuelve a disparar el
            // movimiento de fondo (ya se registró en su momento).
            const [reciboPrevio]: any = await connection.query(
                "SELECT idRecibo FROM ventas_pagos WHERE idVenta = ? AND idRecibo IS NOT NULL LIMIT 1",
                [venta.id]
            );
            const idReciboExistente = reciboPrevio.length ? reciboPrevio[0].idRecibo : null;

            await connection.query("DELETE FROM ventas_pagos WHERE idVenta = ?", [venta.id]);

            const pagosProcesados = venta.pagos || [];
            if (pagosProcesados.length > 0) {
                if (idReciboExistente) {
                    for (const pago of pagosProcesados) {
                        const { tipo } = await GetMetodoPago(connection, pago.idMetodo);
                        pago.tipo = tipo;
                        pago.idVenta = venta.id;
                        pago.idRecibo = tipo === 'CUENTA_CORRIENTE' ? null : idReciboExistente;
                        pago.idVentaPago = await InsertPagoVenta(connection, pago);
                    }

                    // La composición de métodos pudo cambiar (ej: parte pasó a Cuenta
                    // Corriente), así que el total del recibo hay que recalcularlo.
                    const totalPagado = pagosProcesados
                        .filter(p => p.tipo !== 'CUENTA_CORRIENTE')
                        .reduce((acc, p) => acc + (p.monto || 0), 0);
                    await connection.query(
                        "UPDATE recibos SET total = ? WHERE id = ?",
                        [totalPagado, idReciboExistente]
                    );
                } else {
                    await this.ProcesarCobroVenta(connection, venta, pagosProcesados, usuario);
                }
            }
        }

        // Reservas de stock (oct-2026): misma validación que en AgregarBody antes de descontar.
        if (facturando && !permitirNegativo && !noMueveStock && venta.productos?.length) {
            const origenReserva = await ProductosRepo.ObtenerIdOrigenReserva(connection, venta.nroRelacionado, venta.tipoRelacionado);
            await ProductosRepo.ValidarDisponibleReservas(connection, venta.productos, { excluirVenta: venta.id, origenReserva });
        }

        await connection.query("DELETE FROM ventas_productos WHERE idVenta = ?", [venta.id]);
        //insertamos los productos de la venta
        if(venta.productos){
            for (const element of venta.productos) {
                element.idVenta = venta.id;
                await InsertProductoVenta(connection, element, false); // Modificar: no recalcula costo, ver nota arriba

                // Mismo gate que en Agregar: un ítem no catalogado no mueve stock.
                if(element.tipoItem === TipoItemVenta.PRESUPUESTO) continue;

                if(facturando && !noMueveStock)
                    await ProductosRepo.ActualizarInventario(connection, element, "-", permitirNegativo)
            }
        }
     
        await connection.query("DELETE FROM ventas_servicios WHERE idVenta = ?", [venta.id]);
        //insertamos los servicios de la venta
        if(venta.servicios){
            for (const element of venta.servicios) {
                element.idVenta = venta.id;
                await InsertServicioVenta(connection, element);
            }
        }

        // Registro de diferencias de la NE contra su Pedido/Presupuesto de origen (dic-2026).
        await RegistrarDiferenciasOrigen(connection, venta);

        //insertamos los datos de la factura de la venta
        if(venta.factura){
            venta.factura.idVenta = venta.id;
            await InsertFacturaVenta(connection, venta.factura, venta.idEmpresa!);

            // F3.3 - HANDOFF blindaje facturacion y logs. /facturar todavia no conoce
            // idVenta (se genera aca, en Agregar/Modificar); si vino un idEmision
            // (respuesta de FacturacionServ.Facturar) se vincula la fila fe_emisiones
            // con esta venta, DENTRO de la misma transaccion (ver comentario de
            // FeEmisionesRepo.VincularVenta - si esta transaccion hace rollback, el
            // vinculo tiene que revertirse con ella).
            if (venta.factura.idEmision) {
                await FeEmisionesRepo.VincularVenta(connection, venta.factura.idEmision, venta.id!);
            }
        }

        return "OK"
    }

    async Modificar(venta:Venta, usuario: string): Promise<string>{
        const errorFechaEntrega = ValidarFechaEntregaObligatoria(venta) ?? ValidarDatosFacturacionNotaEmpaque(venta);
        if (errorFechaEntrega)
            throw new AppError(CodigoError.VALIDACION, errorFechaEntrega, 400, { modulo: 'VentasRepository', metodo: 'Modificar' });

        const connection = await db.getConnection();

        try {
            //Iniciamos una transaccion
            await connection.beginTransaction();
            const resultado = await this.ModificarBody(connection, venta, usuario);
            //Mandamos la transaccion
            await connection.commit();
            return resultado;

        } catch (error:any) {
            //Si ocurre un error volvemos todo para atras
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }

    // F4.1 - HANDOFF blindaje facturacion y logs. Metodos usados por FacturacionService
    // (endpoint /ventas/emitir) para persistir la venta DENTRO de su propia transaccion,
    // compartida con el pedido de CAE a ARCA. A diferencia de Agregar()/Modificar(), acá
    // el caller abre y cierra la transaccion (no estos metodos), y la venta llega
    // TODAVIA SIN venta.factura: AgregarBody/ModificarBody no insertan nada en
    // ventas_factura si no hay factura seteada (mismo `if(venta.factura)` de siempre), asi
    // que el stock/la venta se persisten primero, y recien despues de que ARCA aprueba el
    // CAE se llama a VincularFacturaVenta con venta.factura ya completo.
    async PersistirVentaNueva(connection: PoolConnection, venta: Venta, usuario: string): Promise<string> {
        // facturando=true explicito: ver comentario en AgregarBody.
        return this.AgregarBody(connection, venta, usuario, true);
    }

    async PersistirVentaExistente(connection: PoolConnection, venta: Venta, usuario: string): Promise<string> {
        return this.ModificarBody(connection, venta, usuario, true);
    }

    // Mismo bloque que ya corre dentro de AgregarBody/ModificarBody cuando venta.factura
    // viene seteado desde el arranque (caso Cotizacion/NC X, que siguen llamando a
    // Agregar/Modificar directo). Para /ventas/emitir se llama aparte, una vez que ARCA
    // ya aprobo el CAE y venta.factura se completo con el resultado.
    async VincularFacturaVenta(connection: PoolConnection, venta: Venta): Promise<void> {
        if (venta.factura) {
            venta.factura.idVenta = venta.id;
            await InsertFacturaVenta(connection, venta.factura, venta.idEmpresa!);

            if (venta.factura.idEmision) {
                await FeEmisionesRepo.VincularVenta(connection, venta.factura.idEmision, venta.id!);
            }
        }
    }

    // Wrapper publico de ValidarFacturacionDePresupuesto (funcion de modulo, no exportada)
    // para que FacturacionService la corra como primer paso de /ventas/emitir (validacion
    // de negocio, sin ARCA de por medio), igual que ya hace Agregar().
    // Desde oct-2026 también valida la facturación desde una Nota de Empaque (el nombre del
    // método se mantiene para no tocar FacturacionService; es el único punto de validación
    // previo a /ventas/emitir).
    async ValidarPresupuestoParaFacturar(connection: PoolConnection, venta: Venta, usuario?: string): Promise<string | null> {
        return (await ValidarFacturacionDePresupuesto(connection, venta))
            ?? (await ValidarFacturacionDeNotaEmpaque(connection, venta))
            ?? (await ValidarFacturacionDePedido(connection, venta))
            ?? (await ValidarNotaCreditoSobreAdelanto(connection, venta))
            ?? (await ValidarMotivoSinProductos(connection, venta))
            ?? (await ValidarLineasSinProductos(venta))
            ?? (await ValidarPermisoSinProductos(connection, venta, usuario))
            ?? (await ValidarSinMovimientoStock(connection, venta, usuario));
    }

    // F4.3 - HANDOFF blindaje facturacion y logs. Persiste la venta de un pendiente
    // fiscal (fe_emisiones APROBADO_SIN_REGISTRAR o INCIERTO-que-existia) a partir del
    // `payloadVenta` guardado, SIN volver a llamar a ARCA - el CAE ya es real. A
    // diferencia de PersistirVentaNueva/PersistirVentaExistente:
    // - permitirNegativo=true en ActualizarInventario (decision de negocio: el
    //   comprobante fiscal manda sobre el stock, sec. 2 del handoff).
    // - marca ventas.regularizacionArca=1 DESPUES de persistir, con un UPDATE aparte
    //   (ni AgregarBody ni UpdateVenta tocan esa columna hoy - no se las modifica para
    //   este unico caso, total son todos los otros callers los que las usan).
    async PersistirVentaRegularizada(connection: PoolConnection, venta: Venta, usuario: string, modificando: boolean): Promise<string> {
        if (modificando) {
            // ModificarBody devuelve "OK" (no un id): la venta modificada ya trae su
            // propio `id` en el payload, igual que Emitir() lo usa para su propia rama
            // `modificando`.
            await this.ModificarBody(connection, venta, usuario, true, true);
        } else {
            venta.id = Number(await this.AgregarBody(connection, venta, usuario, true, true));
        }

        await connection.query("UPDATE ventas SET regularizacionArca = 1 WHERE id = ?", [venta.id]);

        return venta.id!.toString();
    }

    async Aprobar(data:any, usuario: string){
        const connection = await db.getConnection();
        
        try {
            await connection.beginTransaction();

            // Aprobar RESERVA stock (oct-2026): se valida que haya disponible (stock físico menos lo
            // reservado por otras NE Aprobadas) antes de pasar a Aprobada. Va en
            // transacción y con locks (fila de la NE, sus ítems y el stock de los talles) para que
            // dos aprobaciones simultáneas de la misma prenda no pasen las dos. La primera lectura
            // tiene que ser con lock (ver ValidarDisponibleReservas).
            const [filas]: any = await connection.query(
                "SELECT idProceso, estado, fechaBaja, idEmpresa, idTComprobante FROM ventas WHERE id = ? FOR UPDATE",
                [data.idVenta]
            );
            const fila = filas?.[0];

            // Solo se aprueba una Nota de Empaque que todavía está Pendiente: evita
            // reaprobar una que ya fue asociada/facturada por error desde el listado (en ese caso
            // no hace nada, como antes). Una NE dada de baja no se aprueba.
            if (fila && fila.idProceso === IdProceso.NOTA_EMPAQUE && fila.estado === EstadoVenta.PENDIENTE) {
                if (fila.fechaBaja) {
                    throw new AppError(
                        CodigoError.VALIDACION,
                        'La nota de empaque fue dada de baja y no se puede aprobar.',
                        409,
                        { modulo: 'VentasRepository', metodo: 'Aprobar', idVenta: data.idVenta }
                    );
                }

                const [items]: any = await connection.query(
                    `SELECT idProducto, idLineaTalle, tipoItem, t1, t2, t3, t4, t5, t6, t7, t8, t9, t10
                     FROM ventas_productos WHERE idVenta = ? FOR UPDATE`,
                    [data.idVenta]
                );
                await ProductosRepo.ValidarDisponibleReservas(connection, items, { excluirVenta: data.idVenta });

                // Las NE anteriores a nov-2026 no tienen empresa ni comprobante: hay que completarlos (editando la
                // nota) antes de aprobarlas, porque la aprobación es justamente el control de esos datos.
                if (!fila.idEmpresa || !fila.idTComprobante) {
                    throw new AppError(
                        CodigoError.VALIDACION,
                        'La nota de empaque no tiene cargados los datos de facturación (empresa y tipo de comprobante). Editala, completalos y volvé a aprobarla.',
                        409,
                        { modulo: 'VentasRepository', metodo: 'Aprobar', idVenta: data.idVenta }
                    );
                }

                // Aprobador elegido a mano (nov-2026): en la fábrica las máquinas se comparten entre
                // usuarios, así que quien aprueba no es necesariamente el de la sesión. Se valida
                // acá porque el front solo es una ayuda: tiene que existir y no ser "admin".
                const [aprobadores]: any = await connection.query(
                    "SELECT usuario FROM usuarios WHERE id = ? AND LOWER(usuario) <> 'admin'",
                    [data.idUsuarioAprobador ?? 0]
                );
                const aprobador: string | undefined = aprobadores?.[0]?.usuario;
                if (!aprobador) {
                    throw new AppError(
                        CodigoError.VALIDACION,
                        'Tenés que elegir el usuario que aprueba la nota de empaque.',
                        400,
                        { modulo: 'VentasRepository', metodo: 'Aprobar', idVenta: data.idVenta }
                    );
                }

                // Se registra quién y cuándo aprobó (auditoría de la NE, oct-2026): no hay roles de
                // aprobación, así que esto es lo que permite reconstruir el control después. El
                // usuario de la sesión no se pierde: queda en el log junto al aprobador elegido.
                await connection.query(
                    `UPDATE ventas SET estado = '${EstadoVenta.APROBADA}', usuarioAprobacion = ?, fechaAprobacion = NOW() WHERE id = ? AND idProceso = ${IdProceso.NOTA_EMPAQUE} AND estado = '${EstadoVenta.PENDIENTE}'`,
                    [aprobador, data.idVenta]
                );
                logger.info(`NE ${data.idVenta} aprobada por ${aprobador} (sesión: ${usuario ?? 'desconocido'}).`);
            }

            await connection.commit();
            return("OK");

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    // Resumen de Notas de Empaque pendientes de control (oct-2026): el cliente exige revisarlas
    // todas antes de terminar el día, así que el menú muestra cuántas hay y cuántas son de días
    // anteriores ("atrasadas": fecha < hoy). "Pendiente" = todavía no pasó el control manual
    // (ver Aprobar). Las dadas de baja no cuentan. `hoy` se arma con moment() igual que el
    // resto de las fechas de ventas (ver Agregar).
    async ResumenNotasEmpaquePendientes(): Promise<{ total: number, atrasadas: number, porFacturar: number }> {
        const connection = await db.getConnection();
        try {
            const hoy = moment().format('YYYY-MM-DD');
            const [rows]: any = await connection.query(
                // total/atrasadas: NE sin controlar (Pendiente). porFacturar: NE ya controladas
                // (Aprobada) que todavía no se facturaron.
                `SELECT IFNULL(SUM(estado = '${EstadoVenta.PENDIENTE}'), 0) AS total,
                        IFNULL(SUM(estado = '${EstadoVenta.PENDIENTE}' AND fecha < ?), 0) AS atrasadas,
                        IFNULL(SUM(estado = '${EstadoVenta.APROBADA}'), 0) AS porFacturar
                 FROM ventas
                 WHERE idProceso = ${IdProceso.NOTA_EMPAQUE}
                   AND estado IN ('${EstadoVenta.PENDIENTE}', '${EstadoVenta.APROBADA}')
                   AND fechaBaja IS NULL`,
                [hoy]
            );
            return { total: Number(rows[0].total), atrasadas: Number(rows[0].atrasadas), porFacturar: Number(rows[0].porFacturar) };
        } finally {
            connection.release();
        }
    }

    //#region OTROS
    async ObtenerQRFactura(idVenta:number){
        const connection = await db.getConnection();

        try {
            const consulta = " SELECT vf.cae, vf.ticket, vf.tipoFactura, vf.neto, vf.iva, vf.dni, vf.tipodni, vf.ptoVenta, v.fecha, v.idEmpresa " +
                             " FROM ventas_factura vf " +
                             " INNER JOIN ventas v on v.id = vf.idVenta " +
                             " WHERE vf.idVenta = ? "

            const [resultado] = await connection.query(consulta, idVenta);
            const row = resultado[0];

            // Ventas sin comprobante fiscal (Sin Comprobante=99, NC X=100, ND X=101) nunca
            // tienen fila en ventas_factura - el frontend ya evita llamar a este endpoint
            // para esos casos (factura.service.ts), pero se deja este chequeo defensivo acá
            // para cualquier otro caller: sin él, row queda undefined y explota con un
            // TypeError críptico al leer row['fecha'] más abajo, envuelto por
            // facturacionService.ObtenerQRFactura en el mensaje genérico "No se pudo generar
            // el QR de la factura." (bug real jul-2026, visto al ver el comprobante de una ND X).
            if (!row) {
                throw { status: 400, message: 'Esta venta no tiene comprobante fiscal (no genera código QR).' };
            }

            const objQR = new ObjQR({
                ver: 1,
                fecha : moment(row['fecha']).format('YYYY-MM-DD'),
                ptoVta : row['ptoVenta'],
                tipoCmp : row['tipoFactura'],
                nroCmp : row['ticket'],
                importe : parseFloat(row['neto']) + parseFloat(row['iva']), 
                moneda : "PES",
                ctz : 1,
                tipoDocRec : row['tipodni'],
                nroDocRec : row['dni'],
                tipoCodAut : "E",
                codAut : row['cae'],
                idEmpresa : row['idEmpresa']
            })

            return objQR;
            
        } catch (error) {
            throw error;
        }finally{
            connection.release();
        }
    }
    //#endregion
}

// Filtro por estado del listado de ventas (oct-2026, acceso rápido a Notas de Empaque
// Pendientes). El valor llega del body y se concatena al SQL, así que NO se interpola
// crudo: solo pasa si es exactamente uno de los EstadoVenta conocidos (lista blanca).
function FiltroEstadoSql(estado: any): string {
    if (typeof estado !== 'string' || estado === '') return '';
    const valido = (Object.values(EstadoVenta) as string[]).includes(estado);
    if (!valido) return '';
    // Asociado/Asociada: hay filas con los dos géneros (la Nota de Empaque quedó con 'Asociado' en
    // datos viejos), así que el filtro del listado los trae juntos (nov-2026).
    if (estado === EstadoVenta.ASOCIADO || estado === EstadoVenta.ASOCIADA)
        return ` AND v.estado IN ('${EstadoVenta.ASOCIADO}', '${EstadoVenta.ASOCIADA}')`;
    return ` AND v.estado = '${estado}'`;
}

// Orden del listado (nov-2026). Lista blanca: nunca se arma el SQL con el texto que llega del front.
// Al ordenar por entrega las ventas sin fecha de entrega van siempre al final.
function OrdenVentasSql(orden: any, direccion: any): string {
    const dir = String(direccion ?? '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    switch (orden) {
        case 'fechaEntrega':
            return ` ORDER BY (v.fechaEntrega IS NULL) ASC, v.fechaEntrega ${dir}, v.fecha DESC, v.hora DESC, v.id DESC `;
        case 'total':
            return ` ORDER BY v.total ${dir}, v.id DESC `;
        case 'fecha':
            return ` ORDER BY v.fecha ${dir}, v.hora ${dir}, v.id ${dir} `;
        default:
            return " ORDER BY v.fecha DESC, v.hora DESC, v.id DESC ";
    }
}

// Entregas sin cargo con mercadería sin devolver (F4.3): entregado (prendas + servicios de la ESC)
// mayor que lo devuelto en sus Devoluciones de entrega vigentes. Se compara en total y no por
// producto porque ValidarYNormalizarDevolucionEntrega ya impide devolver más de lo entregado por
// ítem. Las devoluciones se cuentan sin importar su fecha (pueden caer fuera del rango filtrado).
// El estado de la ESC no sirve para esto: queda "Finalizada" aunque se devuelva todo.
function FiltroConSaldoPorDevolverSql(tipo?: string): string {
    const p = ProcesosSinCargo(tipo);
    const devueltoDe = (tabla: string) => `
        SELECT SUM(dl.cantidad) FROM ventas d
            INNER JOIN ${tabla} dl ON dl.idVenta = d.id
        WHERE d.idProceso = ${p.devolucion} AND d.fechaBaja IS NULL
            AND d.tipoRelacionado = '${p.tipoRelacionado}'
            AND d.nroRelacionado = v.nroProceso AND d.idCliente = v.idCliente`;
    return ` AND v.idProceso = ${p.emision} AND (
        IFNULL((SELECT SUM(el.cantidad) FROM ventas_productos el WHERE el.idVenta = v.id), 0)
        + IFNULL((SELECT SUM(es.cantidad) FROM ventas_servicios es WHERE es.idVenta = v.id), 0)
        - IFNULL((${devueltoDe('ventas_productos')}), 0)
        - IFNULL((${devueltoDe('ventas_servicios')}), 0)
    ) > 0.0001 `;
}

async function ObtenerQuery(filtros:any,esTotal:boolean):Promise<string>{
    try {
        //#region VARIABLES
        let query:string;
        let filtro:string = "";
        let paginado:string = "";
        let condicional:string = "";
        let adicional:string = "";
    
        let count:string = "";
        let endCount:string = "";
        //#endregion

        // #region FILTROS
        if (filtros.cliente && filtros.cliente != 0){

            if(filtros.soloAbiertas){
                // Excluye todo lo que ya fue usado/cerrado: Asociado/a (en uso por otro
                // proceso, todavía sin comprobante), Facturado/a (circuito cerrado con
                // comprobante - incluye al Presupuesto facturado directo desde ago-2026,
                // ver RELACION_CIERRE en ventaEstados.ts), Finalizado/a y Relacionado
                // (Presupuesto usado para armar un Pedido/Nota, ver EstadoVenta.RELACIONADO).
                filtro += " AND (estado <> 'Asociado' AND estado <> 'Asociada' AND estado <> 'Facturado' AND estado <> 'Facturada' AND estado <> 'Finalizado' AND estado <> 'Finalizada' AND estado <> 'Relacionado')";
                // Una Nota de Empaque no debe poder elegirse para relacionar/facturar
                // hasta que fue validada (Aprobada): mientras está Pendiente no aparece.
                filtro += ` AND NOT (v.idProceso = ${IdProceso.NOTA_EMPAQUE} AND estado = '${EstadoVenta.PENDIENTE}')`;
            }

            filtro += "AND v.idCliente = " + filtros.cliente;
        }
             
        if(filtros.nroEditando && filtros.nroEditando != 0)
            filtro += " AND v.id <> " + filtros.nroEditando;

        if (filtros.idVenta && filtros.idVenta != 0)
            filtro += " AND v.id = " + filtros.idVenta;

        if (filtros.tipo){
            if (filtros.tipo == 'factura')
                filtro += " AND v.idProceso IN (1,2,3,4," + IdProceso.ENTREGA_SIN_CARGO + "," + IdProceso.DEVOLUCION_ENTREGA + ") ";
            if (filtros.tipo == 'pre')
                filtro += " AND v.idProceso IN (5,6,7) ";
            if (filtros.tipo == 'obsequio')
                filtro += " AND v.idProceso IN (" + IdProceso.OBSEQUIO + "," + IdProceso.DEVOLUCION_OBSEQUIO + ") ";
        }

        if(filtros.idProceso && filtros.idProceso != 0){
            filtro += " AND v.idProceso = " + filtros.idProceso;
        }
        if(filtros.nroProceso && filtros.nroProceso != 0){
            filtro += " AND v.nroProceso = " + filtros.nroProceso;
        }
        filtro += FiltroEstadoSql(filtros.estado);
        // Solo documentos abiertos (nov-2026, atajo "Entregas de esta semana"): excluye los ya cerrados/usados.
        if (filtros.soloPendientes)
            filtro += ` AND v.estado NOT IN (${ESTADOS_PRE_CERRADOS.map(e => `'${e}'`).join(', ')})`;
        if (filtros.conSaldoPorDevolver) filtro += FiltroConSaldoPorDevolverSql(filtros.tipo);

        if (filtros.fechas?.length === 2 && filtros.fechas[0] && filtros.fechas[1]) {
            const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');

            filtro += ` AND v.fecha >= '${desde}' AND v.fecha < '${hasta}'`;
        }

        // Filtro por fecha de entrega prometida (solo aplica a Presupuesto/Pedido/
        // Nota de Empaque - en el resto de los procesos la columna queda NULL, por lo
        // que este filtro simplemente no matchea nada ahí).
        if (filtros.fechasEntrega?.length === 2 && filtros.fechasEntrega[0] && filtros.fechasEntrega[1]) {
            const desdeEntrega = moment.utc(filtros.fechasEntrega[0]).format('YYYY-MM-DD');
            const hastaEntrega = moment.utc(filtros.fechasEntrega[1]).add(1, 'day').format('YYYY-MM-DD');

            filtro += ` AND v.fechaEntrega >= '${desdeEntrega}' AND v.fechaEntrega < '${hastaEntrega}'`;
        }

        if(filtros.idCliente && filtros.idCliente != 0){
            filtro += " AND v.idCliente = " + filtros.idCliente;
        }

        if(filtros.impagas == 1){
            filtro += " AND v.impaga = " + filtros.impagas;
        }
        if(filtros.desdeCuenta && filtros.desdeCuenta == true){
            condicional += " ,p.entregado ,SUM(v.total - IFNULL(p.entregado, 0)) AS deuda "
            // Por tipo, no por id: (9, 12) son ids fijos de "Saldo a favor"/"Cuenta
            // Corriente" válidos solo para la empresa 1 - en el resto de las empresas
            // el pago CC no quedaba excluido acá y "deuda" daba de menos. Mismo bug
            // que en cuentasRepository.ts (ObtenerQueryVentasCliente), corregido 07/2026.
            adicional += " LEFT JOIN (" +
                        " SELECT vp.idVenta, SUM(vp.monto) AS entregado" +
                        " FROM ventas_pagos vp" +
                        " JOIN metodos_pago mp ON mp.id = vp.idMetodo" +
                        " WHERE mp.tipo NOT IN ('SALDO_FAVOR', 'CUENTA_CORRIENTE') " +
                        " GROUP BY vp.idVenta " +
                        " ) p ON p.idVenta = v.id ";
        }
        // #endregion
        if (esTotal)
        {//Si esTotal agregamos para obtener un total de la consulta
            count = "SELECT COUNT(*) AS total FROM ( ";
            endCount = " ) as subquery";
        }
        else
        {//De lo contrario paginamos
            if (filtros.tamanioPagina != null)
                paginado = " LIMIT " + filtros.tamanioPagina + " OFFSET " + ((filtros.pagina - 1) * filtros.tamanioPagina);
        }

        //Arma la Query con el paginado y los filtros correspondientes
        query = count +
                " SELECT v.*, c.nombre, c.razonSocial, c.idCondIva, c.idTipoDocumento, c.documento, c.idCategoria, ci.descripcion AS condicionIva, pv.descripcion AS proceso, ptv.descripcion AS punto, e.razonSocial AS empresa, tc.descripcion AS tipoComprobante, td.descripcion AS tipoDescuento " +
                condicional + 
                " FROM ventas v " + 
                " LEFT JOIN clientes c ON c.id = v.idCliente " +
                " LEFT JOIN procesos_venta pv ON pv.id = v.idProceso " +
                " LEFT JOIN empresas e ON e.id = v.idEmpresa " +
                " LEFT JOIN puntos_venta ptv ON ptv.id = v.idPunto " +
                " LEFT JOIN tipos_comprobantes tc ON tc.id = v.idTComprobante " +
                " LEFT JOIN tipos_descuento td ON td.id = v.idTDescuento " +
                " LEFT JOIN condiciones_iva ci ON ci.id = c.idCondIva " +
                adicional +
                " WHERE v.fechaBaja IS NULL " +
                filtro +
                " GROUP BY v.id " +
                ((filtros.desdeCuenta && filtros.desdeCuenta == true) ? ', p.entregado' : '') +
                OrdenVentasSql(filtros.orden, filtros.direccion) +
                paginado +
                endCount;
        return query;
            
    } catch (error) {
        throw error; 
    }
}

async function ObtenerPagosVenta(connection, idVenta:number){
    try {
        const consulta = `
            SELECT
                vp.*,
                mp.tipo AS tipo_metodo,
                ${SQL_METODO_PAGO_CASE} AS metodo_pago
            FROM ventas_pagos vp
            LEFT JOIN metodos_pago mp ON mp.id = vp.idMetodo
            LEFT JOIN fondos f        ON f.id  = mp.idFondo
            WHERE vp.idVenta = ?
        `;

        const [rows] = await connection.query(consulta, [idVenta]);
        const pagos:PagosVenta[] = [];

        if (Array.isArray(rows)) {
            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];

                let pago:PagosVenta = new PagosVenta();
                pago.id = row['id'];
                pago.idVenta = row['idVenta'];
                pago.idMetodo = row['idMetodo'];
                pago.metodo = row['metodo_pago'];
                // Por tipo, no por id fijo (idMetodo es específico de cada empresa) -
                // lo usa el frontend para excluir Cuenta Corriente del "entregado" en
                // la pantalla de pago de venta (ver entrega-dinero.component.ts).
                pago.tipo = row['tipo_metodo'];
                pago.monto = parseFloat(row['monto']);
                pagos.push(pago);
              }
        }

        return pagos;

    } catch (error) {
        throw error; 
    }
}

async function ObtenerServiciosVenta(connection, idVenta:number){
    try {
        // topeDescuento sale del catálogo `servicios`, NO de la línea: `ventas_servicios`
        // nunca lo persistió (por eso existe `importeDescuento`, ver migración
        // 20260707120000). Sin traerlo acá, al facturar un Presupuesto/Pedido los
        // servicios llegaban al front con topeDescuento undefined y el cálculo caía al
        // `?? 100` (descuento pleno), aplicando el descuento general a servicios con tope
        // 0. Bug real reportado ago-2026: presupuesto de $300.000 en productos + $12.500
        // en servicios con 10% -> descontaba $31.250 en vez de $30.000.
        const consulta = "SELECT vs.*, s.descripcion, s.codigo, s.topeDescuento FROM ventas_servicios vs " +
                         "LEFT JOIN servicios s ON s.id = vs.idServicio " +
                         "WHERE vs.idVenta = ? "

        const [rows] = await connection.query(consulta, [idVenta]);

        const servicios:ServiciosVenta[] = [];

        if (Array.isArray(rows)) {
            for (let i = 0; i < rows.length; i++) { 
                const row = rows[i];
                
                let servicio:ServiciosVenta = new ServiciosVenta();
                servicio.idVenta = row['idVenta'];
                servicio.idServicio = row['idServicio'];
                servicio.codServicio = row['codigo'];
                servicio.nomServicio = row['descripcion'];
                servicio.cantidad = parseInt(row['cantidad']);
                servicio.unitario = parseFloat(row['precio']);
                // Ancla de catálogo (oct-2026). Filas anteriores a la migración tienen NULL: se deja
                // undefined a propósito (NO caer a `precio`, como hacen los productos) porque en
                // listas fijas `precio` ya trae el % horneado y usarlo de ancla lo descontaría dos veces.
                servicio.precio = row['precioLista'] != null ? parseFloat(row['precioLista']) : undefined;
                servicio.total = parseFloat(row['total']);
                // Tope vigente HOY en el catálogo, no el que tenía al momento de la venta
                // original (ese dato no se persiste). Es lo correcto para este uso: el
                // consumidor es el flujo de facturar un Presupuesto/Pedido, donde el
                // descuento se aplica AHORA. Para reconstruir una venta ya cerrada hay que
                // seguir usando el importeDescuento persistido, no recalcular con esto.
                servicio.topeDescuento = row['topeDescuento'] != null ? parseFloat(row['topeDescuento']) : undefined;
                servicio.importeDescuento = row['importeDescuento'] != null ? parseFloat(row['importeDescuento']) : undefined;
                servicios.push(servicio);
              }
        }

        return servicios;

    } catch (error) {
        throw error; 
    }
}

// Resuelve las líneas de una venta sin mirar `idProceso`: cada fila declara su propio
// origen en `tipoItem` (ver TipoItemVenta / migración 20260801120000). Antes esto
// brancheaba por `idProceso == 5`, heurística que se rompía al facturar un Presupuesto:
// la venta pasaba a idProceso 1/2 pero las líneas seguían apuntando a
// productos_presupuesto, así que el INNER JOIN contra `productos` hacía desaparecer la
// línea o - peor - matcheaba otro producto con el mismo id y lo imprimía en el
// comprobante (las dos tablas tienen numeración independiente y ambas arrancan en 1).
//
// LEFT JOIN a las dos tablas en una sola query: si una línea quedara huérfana (ítem
// borrado del catálogo) la fila igual se devuelve, con `descripcion` -el snapshot
// guardado al facturar- como fallback del nombre. El INNER JOIN anterior la hacía
// desaparecer en silencio, que en un comprobante es peor que mostrarla incompleta.
async function ObtenerProductosVenta(connection, idVenta:number, idProceso:number){
    try {
        const consulta =
            "SELECT vp.*, " +
            "       COALESCE(cat.codigo, pre.codigo)   AS codigo, " +
            "       COALESCE(cat.nombre, pre.nombre, vp.descripcion) AS nombre, " +
            // Mismo motivo que en ObtenerServiciosVenta: el tope vive en el catálogo, no
            // en la línea. Sin esto, al facturar un Pedido/Nota de Empaque los productos
            // perdían su tope y recibían el descuento general completo.
            // Para tipoItem='PRESUPUESTO' queda NULL (no hay fila en `productos` ni columna
            // equivalente en `productos_presupuesto`) -> el front cae al `?? 100`, que es
            // el comportamiento decidido para esos ítems.
            "       cat.topeDescuento, " +
            "       col.id AS idColor, col.descripcion AS color, col.hexa " +
            "FROM ventas_productos vp " +
            "LEFT JOIN productos cat " +
            "       ON cat.id = vp.idProducto AND vp.tipoItem = ? " +
            "LEFT JOIN productos_presupuesto pre " +
            "       ON pre.id = vp.idProducto AND vp.tipoItem = ? " +
            "LEFT JOIN colores col ON col.id = cat.idColor " +
            "WHERE vp.idVenta = ? ";

        const [rows] = await connection.query(consulta, [TipoItemVenta.CATALOGO, TipoItemVenta.PRESUPUESTO, idVenta]);
        const productos:ProductosVenta[] = [];

        if (Array.isArray(rows)) {
            for (let i = 0; i < rows.length; i++) { 
                const row = rows[i];
                
                let producto:ProductosVenta = new ProductosVenta();
                producto.idVenta = row['idVenta'];
                producto.idProducto = row['idProducto'];
                // Default defensivo a CATALOGO: filas anteriores a la migración no tienen
                // el campo, y ese era su comportamiento efectivo.
                producto.tipoItem = row['tipoItem'] ?? TipoItemVenta.CATALOGO;
                producto.descripcion = row['descripcion'] ?? undefined;
                producto.codProducto = row['codigo'];
                producto.nomProducto = row['nombre'];
                producto.cantidad = row['cantidad'];
                producto.idLineaTalle = row['idLineaTalle'];
                producto.t1 = parseInt(row['t1']);
                producto.t2 = parseInt(row['t2']);
                producto.t3 = parseInt(row['t3']);
                producto.t4 = parseInt(row['t4']);
                producto.t5 = parseInt(row['t5']);
                producto.t6 = parseInt(row['t6']);
                producto.t7 = parseInt(row['t7']);
                producto.t8 = parseInt(row['t8']);
                producto.t9 = parseInt(row['t9']);
                producto.t10 = parseInt(row['t10']);
                // precio = ancla de precio de lista para recálculos posteriores (ver
                // calcularPrecioCliente en el front). Se reconstruye desde precioLista si la
                // venta ya la tiene guardada; si es una venta vieja sin precioLista (columna
                // agregada después), se cae al precio final como aproximación, igual que antes.
                producto.precio = row['precioLista'] != null ? parseFloat(row['precioLista']) : parseFloat(row['precio']);
                producto.precioLista = row['precioLista'] != null ? parseFloat(row['precioLista']) : undefined;
                producto.unitario = parseFloat(row['precio']);
                producto.total = parseFloat(row['total']);
                producto.topeDescuento = row['topeDescuento'] != null ? parseFloat(row['topeDescuento']) : undefined;
                producto.importeDescuento = row['importeDescuento'] != null ? parseFloat(row['importeDescuento']) : undefined;
                // NULL real (sin costo/histórica) se mantiene como undefined, nunca 0 - ver
                // costoUnitario en models/Venta.ts.
                producto.costoUnitario = row['costoUnitario'] != null ? parseFloat(row['costoUnitario']) : undefined;
                producto.tallesSeleccionados = row['talles'];
                producto.color = row['color'];
                producto.hexa = row['hexa'];
                // Solo el catálogo real tiene talles. Para un ítem de presupuesto este id
                // no existe en `talles_producto`, y consultarlo devolvía los talles de OTRO
                // producto (el que tuviera ese mismo id en el catálogo).
                producto.talles = producto.tipoItem === TipoItemVenta.CATALOGO
                    ? await ProductosRepo.ObtenerTallesProducto(producto.idProducto!)
                    : [];

                productos.push(producto);
              }
        }

        return productos;

    } catch (error) {
        throw error; 
    }
}

async function ObtenerFacturaVenta(connection, idVenta:number){
    try {
        const consulta = " SELECT vf.*, tc.cod_arca desComprobante FROM ventas_factura vf " + 
                         " INNER JOIN tipos_comprobantes tc ON tc.id = vf.tipoFactura " +
                         " WHERE idVenta = ? "

        const [rows] = await connection.query(consulta, [idVenta]);
        if(rows.length==0) return undefined;

        const row = rows[0];
        const factura:FacturaVenta = new FacturaVenta(
            {
                cae: row['cae'], 
                caeVto: row['caeVto'], 
                ticket: row['ticket'], 
                tipoComprobante: row['tipoFactura'], 
                neto: parseFloat(row['neto']), 
                iva: parseFloat(row['iva']), 
                dni: row['dni'],
                tipoDni: row['tipoDni'],
                ptoVenta: row['ptoVenta'],
                condReceptor: row['condReceptor'],
                desComprobante: row['desComprobante'],
                comprobanteAsociado: {
                    tipo: row['tipoRelacionado'],
                    numero: row['ticketRelacionado'],
                    puntoVenta: row['ptoVentaRelacionado'],
                },
            }
        );

        return factura;

    } catch (error) {
        throw error; 
    }
}

// tipoOriginal: venta.proceso (descripción de procesos_venta, ej. "FACTURA"/
// "COTIZACION") de la venta que se está consultando. nroRelacionado guarda solo
// el nroProceso del comprobante original, y nroProceso NO es único global (solo
// UNIQUE(idProceso, nroProceso) - ver migración 20260825120000): una Factura y
// una Cotización pueden compartir el mismo número. Sin este filtro, las NC de
// una chocaban con las de la otra cuando coincidía el número (bug real: venta
// 218, sep-2026). tipoRelacionado se persiste con este mismo string al crear la
// NC (ver armarObjetoVenta en notas-venta.component.ts, front).
async function ObtenerNotasVenta(connection, nroProceso:number, tipoOriginal:string, idProcesoNota:number = IdProceso.NOTA_CREDITO){
    try {
        const consulta = " SELECT id, nroProceso, total, idTComprobante FROM ventas " +
                         " WHERE nroRelacionado = ? AND idProceso = ? AND tipoRelacionado = ? "

        const [rows] = await connection.query(consulta, [nroProceso, idProcesoNota, tipoOriginal]);
        const notas:NotaCreditoVenta[] = [];

        if (Array.isArray(rows)) {
            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];

                const nota:NotaCreditoVenta = new NotaCreditoVenta();
                nota.idNotaVenta = row['id'];
                nota.nroProceso = row['nroProceso'];
                nota.total = row['total'];
                nota.idTipoComprobante = row['idTComprobante'];

                notas.push(nota);
              }
        }

        return notas;

    } catch (error) {
        throw error; 
    }
}


// Cantidades ya acreditadas por NC de un tipo de comprobante dado (fiscal NC_A/B/C
// o interna NC_X) ya emitidas sobre esta venta - permite al front (PrepararPreciosVenta)
// calcular el remanente disponible al emitir una nueva NC del mismo tipo, para
// devoluciones parciales sucesivas (sep-2026). Mismo criterio de
// nroRelacionado/idProceso=3/tipoRelacionado que ObtenerNotasVenta (ver su comentario).
// idsComprobante filtra por tipo: fiscal y interna son buckets independientes (una NC
// interna/X no resta saldo del comprobante fiscal original, y viceversa - ver
// ObtenerCantidadesAcreditadas/ObtenerCantidadesAcreditadasInterna más abajo).
async function ObtenerCantidadesAcreditadasPorTipo(connection, nroProceso:number, tipoOriginal:string, idsComprobante:number[], idProcesoNota:number = IdProceso.NOTA_CREDITO): Promise<CantidadesAcreditadas> {
    try {
        const resultado = new CantidadesAcreditadas();
        const placeholdersComprobante = idsComprobante.map(() => '?').join(',');

        const [notas] = await connection.query(
            `SELECT id, total FROM ventas WHERE nroRelacionado = ? AND idProceso = ? AND tipoRelacionado = ? AND idTComprobante IN (${placeholdersComprobante})`,
            [nroProceso, idProcesoNota, tipoOriginal, ...idsComprobante]
        );

        if (!Array.isArray(notas) || notas.length === 0) {
            return resultado;
        }

        const idsNotas = notas.map(n => n['id']);
        resultado.totalAcreditado = notas.reduce(
            (acc, n) => acc + (parseFloat(n['total']) || 0), 0
        );

        const placeholders = idsNotas.map(() => '?').join(',');

        // Se suma por idProducto+tipoItem, NO por idLineaTalle: confirmado con datos
        // reales (sep-2026) que idLineaTalle se repite entre líneas de DISTINTO
        // color/idProducto dentro de la misma venta (es un id de "tanda" del alta
        // en el carrito, no un identificador único por línea) - agrupar por ahí
        // hacía que acreditar 1 color marcara como acreditados los otros colores
        // del mismo producto. tipoItem entra en el agrupado porque idProducto es
        // FK polimórfica (productos vs productos_presupuesto).
        const [productos] = await connection.query(
            `SELECT idProducto, tipoItem,
                    SUM(cantidad) cantidad,
                    SUM(t1) t1, SUM(t2) t2, SUM(t3) t3, SUM(t4) t4, SUM(t5) t5,
                    SUM(t6) t6, SUM(t7) t7, SUM(t8) t8, SUM(t9) t9, SUM(t10) t10
             FROM ventas_productos
             WHERE idVenta IN (${placeholders})
             GROUP BY idProducto, tipoItem`,
            idsNotas
        );

        if (Array.isArray(productos)) {
            resultado.productos = productos.map(p => {
                const item = new CantidadAcreditadaProducto();
                item.idProducto = p['idProducto'];
                item.tipoItem = p['tipoItem'] ?? '';
                item.cantidad = parseFloat(p['cantidad']) || 0;
                item.t1 = parseInt(p['t1']) || 0;
                item.t2 = parseInt(p['t2']) || 0;
                item.t3 = parseInt(p['t3']) || 0;
                item.t4 = parseInt(p['t4']) || 0;
                item.t5 = parseInt(p['t5']) || 0;
                item.t6 = parseInt(p['t6']) || 0;
                item.t7 = parseInt(p['t7']) || 0;
                item.t8 = parseInt(p['t8']) || 0;
                item.t9 = parseInt(p['t9']) || 0;
                item.t10 = parseInt(p['t10']) || 0;
                return item;
            });
        }

        const [servicios] = await connection.query(
            `SELECT idServicio, SUM(cantidad) cantidad
             FROM ventas_servicios
             WHERE idVenta IN (${placeholders})
             GROUP BY idServicio`,
            idsNotas
        );

        if (Array.isArray(servicios)) {
            resultado.servicios = servicios.map(s => {
                const item = new CantidadAcreditadaServicio();
                item.idServicio = s['idServicio'];
                item.cantidad = parseFloat(s['cantidad']) || 0;
                return item;
            });
        }

        return resultado;

    } catch (error) {
        throw error;
    }
}

// Bucket FISCAL (NC_A/B/C) de ObtenerCantidadesAcreditadasPorTipo - ver su comentario.
async function ObtenerCantidadesAcreditadas(connection, nroProceso:number, tipoOriginal:string): Promise<CantidadesAcreditadas> {
    return ObtenerCantidadesAcreditadasPorTipo(connection, nroProceso, tipoOriginal, [TipoComprobante.NC_A, TipoComprobante.NC_B, TipoComprobante.NC_C]);
}

// Bucket INTERNO (NC_X) de ObtenerCantidadesAcreditadasPorTipo (sep-2026) - habilita
// devoluciones parciales sucesivas también para ventas que solo pueden emitir NC
// interna (Cotización, Ticket X, etc. - ver puedeElegirFiscal en notas-venta.component.ts).
async function ObtenerCantidadesAcreditadasInterna(connection, nroProceso:number, tipoOriginal:string): Promise<CantidadesAcreditadas> {
    return ObtenerCantidadesAcreditadasPorTipo(connection, nroProceso, tipoOriginal, [TipoComprobante.NC_X]);
}

//#region INSERT
async function ObtenerProximoNroProceso(connection, idProceso):Promise<number>{
    try {
        // FOR UPDATE: si esta lectura corre dentro de una transacción (caso real,
        // ver Agregar()), bloquea esta fila hasta el commit/rollback - evita que dos
        // ventas del mismo idProceso guardadas en simultáneo calculen el mismo
        // "próximo número". Fuera de una transacción (ver wrapper de clase, usado
        // para preview) no cambia nada: el lock se toma y libera en el acto.
        //
        // MAX(nroProceso) en vez de "ORDER BY id DESC LIMIT 1" (bug real, ago-2026):
        // la versión anterior asumía que la fila con el id más alto siempre tiene el
        // nroProceso más alto. Esa asunción se rompe apenas se hace cualquier
        // renumeración manual de datos (ver correcciones de nroProceso duplicado,
        // memoria pedidos-nroproceso-duplicados) - quedan filas con id bajo y
        // nroProceso alto, y esta función volvía a calcular sobre un nroProceso
        // viejo, chocando una y otra vez contra el mismo número incluso con el
        // reintento de Agregar() (los 5 intentos fallaban igual, porque siempre
        // recalculaba lo mismo). MAX() es correcto sin importar la relación entre
        // id y nroProceso.
        const rows = await connection.query(" SELECT MAX(nroProceso) AS nroProceso FROM ventas WHERE idProceso = ? FOR UPDATE ", idProceso);
        let resultado:number = 0;

        if(rows[0][0].nroProceso == null){
            resultado = 1;
        }else{
            resultado = rows[0][0].nroProceso + 1;
        }
        return resultado;

    } catch (error) {
        throw error;
    }
}

async function UpdateVenta(connection, venta):Promise<void>{
    try {
        const consulta = "UPDATE ventas SET " +
                         " idProceso = ?, " +
                         " idPunto = ?, " +
                         " fecha = ?, " +
                         " hora = ?, " +
                         " idCliente = ?, " +
                         " idLista = ?, " +
                         " idEmpresa = ?, " +
                         " idTComprobante = ?, " +
                         " idTDescuento = ?, " +
                         " descuento = ?, " +
                         " codPromocion = ?, " +
                         " redondeo = ?, " +
                         " total = ?, " +
                         " nroRelacionado = ?, " +
                         " tipoRelacionado = ?, " +
                         " estado = ?, " +
                         " impaga = ?, " +
                         " ajusteTransf = ?, " +
                         " observacion = ?, " +
                         " fechaEntrega = ?, " +
                         " fechaVencimiento = ?, " +
                         " sinMovimientoStock = ? " +
                         " WHERE id = ? ";

        // fechaVencimiento se calcula UNA sola vez, la primera vez que la venta pasa a
        // ser un cierre (Factura/Cotización) - típicamente al facturar un Presupuesto.
        // Si ya tiene un valor guardado, se respeta tal cual quedó al emitir: Modificar
        // se llama en cualquier edición posterior de la venta (ej. corregir una línea),
        // y recalcular contra el diasVencimiento ACTUAL del cliente pisaría el dato
        // histórico si el cliente cambió su plazo de pago después de emitir - contradice
        // el motivo por el que se persiste (exportar el vencimiento tal como se emitió).
        const [ventaActual] = await connection.query("SELECT fechaVencimiento FROM ventas WHERE id = ?", [venta.id]);
        const fechaVencimiento = ventaActual?.[0]?.fechaVencimiento
            ? moment(ventaActual[0].fechaVencimiento).format('YYYY-MM-DD')
            : await ObtenerFechaVencimiento(connection, venta.idProceso, venta.cliente?.id, venta.fecha);
        const parametros = [venta.idProceso, venta.idPunto, moment(venta.fecha).format('YYYY-MM-DD'), moment().format('HH:mm'), venta.cliente.id, venta.idListaPrecio, venta.idEmpresa, venta.idTipoComprobante, venta.idTipoDescuento, venta.descuento, venta.codPromocion, venta.redondeo, venta.total, venta.nroRelacionado, venta.tipoRelacionado, venta.estado, venta.impaga, venta.ajuste, venta.observacion ?? null, venta.fechaEntrega ? moment(venta.fechaEntrega).format('YYYY-MM-DD') : null, fechaVencimiento, venta.sinMovimientoStock ? 1 : 0, venta.id];
        await connection.query(consulta, parametros);
        
    } catch (error) {
        throw error; 
    }
}

// Exportadas para reutilizar la misma lógica de "Valores a Acreditar" desde
// cuentasRepository.ts (Entrega de Dinero de cuenta corriente) - antes esa
// pantalla tenía su propia copia de GetFondoByMetodoPago que no conocía el
// concepto de Cheque/Crédito y mandaba la plata directo a un fondo real.
export async function GetMetodoPago(connection, idMetodoPago): Promise<{ idFondo: number; tipo: string }> {
    const [rows] = await connection.query(
        'SELECT idFondo, tipo FROM metodos_pago WHERE id = ?',
        [idMetodoPago]
    );
    return { idFondo: rows[0].idFondo, tipo: rows[0].tipo };
}

// Tipos de metodos_pago que se pueden usar para COBRARLE a un cliente. El resto de los
// valores del ENUM (TARJETA_PROVEEDOR, CHEQUE_PROPIO, *_PROVEEDOR) son de Compras: si
// llegan a un cobro de cliente no entran al circuito de Valores a Acreditar y la plata
// cae directo en el fondo del método (bug real, nov-2026: cobro de $414.000 cargado con
// "Tarjeta de crédito" TARJETA_PROVEEDOR terminó en el fondo 15). Lista blanca a
// propósito: un tipo nuevo del ENUM queda bloqueado hasta habilitarlo acá.
// Va en los puntos de ALTA de cobros; no en GetMetodoPago, que también se usa al
// revertir/dar de baja pagos viejos y no debe impedir corregir datos históricos.
export const TIPOS_METODO_COBRO_CLIENTE = [
    'CHEQUE', 'CREDITO', 'DEBITO', 'TRANSFERENCIA', 'EFECTIVO', 'DIGITAL', 'CUENTA_CORRIENTE', 'SALDO_FAVOR'
];

export function AsegurarMetodoCobroCliente(tipo: string, idMetodoPago: number): void {
    if (!TIPOS_METODO_COBRO_CLIENTE.includes(tipo)) {
        throw new Error(`El método de pago ${idMetodoPago} (tipo ${tipo}) no es válido para cobros a clientes.`);
    }
}

// Resuelve el método de pago "Saldo a Favor" de una empresa por tipo (no por id
// fijo): metodos_pago está scopeado por empresa, cada una tiene su propia fila
// con un id distinto (mismo criterio ya usado para CUENTA_CORRIENTE en
// cuentasRepository.ts). Se usa solo para la línea informativa de ventas_pagos
// de una NC libre (sin pagos originales de los que prorratear).
export async function GetIdMetodoSaldoAFavor(connection, idEmpresa: number): Promise<number> {
    const [rows] = await connection.query(
        "SELECT id FROM metodos_pago WHERE idEmpresa = ? AND tipo = 'SALDO_FAVOR' LIMIT 1",
        [idEmpresa]
    );
    if (!rows.length) throw new Error(`Método 'Saldo a Favor' no encontrado para la empresa ${idEmpresa}.`);
    return rows[0].id;
}

export async function GetIdFondoValoresAcreditar(connection): Promise<number> {
    const [rows] = await connection.query(
        "SELECT id FROM fondos WHERE nombre = 'Valores a Acreditar' LIMIT 1"
    );
    if (!rows.length) throw new Error("Fondo 'Valores a Acreditar' no encontrado.");
    return rows[0].id;
}

export async function InsertValorAcreditar(connection, valor): Promise<number> {
    const consulta = `
        INSERT INTO valores_acreditar
            (idEmpresa, idVentaPago, tipo, monto, idFondoDestino, estado, usuarioAlta)
        VALUES (?, ?, ?, ?, ?, 'PENDIENTE', ?)
    `;
    const [result] = await connection.query(consulta, [
        valor.idEmpresa,
        valor.idVentaPago,
        valor.tipo,
        valor.monto,
        valor.idFondoDestino ?? null,
        valor.usuarioAlta ?? null
    ]);
    return result.insertId;
}

export async function InsertCheque(connection, idValor: number, cheque): Promise<void> {
    const consulta = `
        INSERT INTO cheques (idValor, numero, banco, importe, fechaCobro, libradorNombre, libradorCuit)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `;
    await connection.query(consulta, [
        idValor,
        cheque.numero,
        cheque.banco,
        cheque.importe,
        moment(cheque.fechaCobro).format('YYYY-MM-DD'),
        cheque.libradorNombre ?? null,
        cheque.libradorCuit ?? null
    ]);
}

// Fondo virtual donde se registra el INGRESO de una retención sufrida (Ganancias/
// IIBB/SUSS): no es plata real, es un crédito fiscal futuro contra AFIP/ARBA/SUSS.
// Ver 20260705120000_create_retenciones.js. Lookup por `tipo` (no por `nombre`,
// más robusto - mismo criterio que GetFondoVirtual en comprasCuentasRepository.ts).
export async function GetIdFondoRetenciones(connection): Promise<number> {
    const [rows] = await connection.query(
        "SELECT id FROM fondos WHERE tipo = 'RETENCIONES_SUFRIDAS' AND activo = 1"
    );
    if (!rows.length) throw new Error("Fondo 'Retenciones Sufridas' no encontrado.");
    return rows[0].id;
}

// Registro minimalista (tipo + importe) de la retención, anclado a un ventas_pagos
// igual que valores_acreditar.idVentaPago: si la operación reparte el monto en
// varios ventas_pagos (ver EntregaDinero en cuentasRepository.ts), se inserta UN
// solo row por el monto total retenido, no uno por fragmento.
export async function InsertRetencion(
    connection,
    idVentaPago: number,
    retencion: { tipo: string; importe: number },
    usuarioAlta?: string
): Promise<void> {
    const consulta = `
        INSERT INTO retenciones (idVentaPago, tipo, importe, usuarioAlta)
        VALUES (?, ?, ?, ?)
    `;
    await connection.query(consulta, [
        idVentaPago,
        retencion.tipo,
        retencion.importe,
        usuarioAlta ?? null
    ]);
}

async function InsertMovimientoFondo(connection, movimiento): Promise<void> {
    try {
        // idEmpresa se agrega acá (jul-2026): antes esta query no lo insertaba, así
        // que cualquier caller que pasara idEmpresa (venta.idEmpresa) lo perdía en
        // silencio - por eso ninguna venta quedaba con empresa asignada en
        // movimientos_fondos, aunque el dato estaba disponible en `venta`.
        const consulta = `
            INSERT INTO movimientos_fondos
            (idCaja, idFondo, tipo, origen, idReferencia, monto, descripcion, usuario, idEmpresa)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const parametros = [
            movimiento.idCaja,
            movimiento.idFondo,
            movimiento.tipo,
            movimiento.origen,
            movimiento.idReferencia ?? null,
            movimiento.monto,
            movimiento.descripcion ?? null,
            movimiento.usuario ?? null,
            movimiento.idEmpresa ?? null
        ];
        await connection.query(consulta, parametros);
    } catch (error) {
        throw error;
    }
}

// Fecha de entrega obligatoria (nov-2026, pedido del cliente): Pedido y Nota de Empaque no se pueden
// guardar sin ella. El Presupuesto queda afuera a propósito (una cotización no compromete entrega).
// Solo mira el documento que se está guardando: no toca los viejos sin fecha hasta que se editen.
function ValidarFechaEntregaObligatoria(venta: Venta): string | null {
    if (venta.idProceso !== IdProceso.PEDIDO && venta.idProceso !== IdProceso.NOTA_EMPAQUE) return null;
    if (venta.fechaEntrega && moment(venta.fechaEntrega).isValid()) return null;
    return 'La fecha de entrega es obligatoria.';
}

// Datos de facturación obligatorios en la Nota de Empaque (nov-2026, pedido del cliente): la NE es el
// paso de control previo a facturar, así que se carga con empresa y tipo de comprobante (Factura A/B/C o
// Cotización) para que se controlen e impriman ANTES de aprobarla. El punto de venta ya es obligatorio
// en toda venta. Solo mira la NE que se guarda: las viejas sin estos datos se completan al editarlas.
function ValidarDatosFacturacionNotaEmpaque(venta: Venta): string | null {
    if (venta.idProceso !== IdProceso.NOTA_EMPAQUE) return null;
    if (!venta.idEmpresa) return 'La empresa con la que se va a facturar es obligatoria en la nota de empaque.';
    if (!venta.idTipoComprobante) return 'El tipo de comprobante con el que se va a facturar es obligatorio en la nota de empaque.';
    return null;
}

// Valida que una venta que se factura a partir de un Presupuesto sea una copia fiel de
// ese presupuesto: mismos ítems, mismas cantidades, mismos precios unitarios. Devuelve
// null si está OK, o el mensaje de error si no.
//
// Por qué existe: el bloqueo de la grilla en addmod-ventas es solo UI. Sin este chequeo,
// un POST armado a mano podría facturar cualquier cosa "en nombre de" un presupuesto
// aprobado, que es justamente lo que el circuito busca impedir (el presupuesto se
// verifica ANTES de relacionarlo; si después se puede editar, la verificación no vale).
//
// Solo aplica al alta desde Presupuesto. No se toca Pedido/Nota de Empaque: esos SÍ
// admiten ajuste al facturar (el precio de un Pedido se negocia, ver permiteEditarPrecio)
// y meterlos acá cambiaría un comportamiento vigente que nadie pidió cambiar.
async function ValidarFacturacionDePresupuesto(connection, venta:Venta): Promise<string | null> {
    const esFacturaDesdePresupuesto =
        venta.tipoRelacionado === TipoRelacionado.PRESUPUESTO &&
        [IdProceso.FACTURA, IdProceso.COTIZACION].includes(venta.idProceso!);

    if (!esFacturaDesdePresupuesto || !venta.nroRelacionado) return null;

    const [ventasOrigen] = await connection.query(
        `SELECT id FROM ventas WHERE idProceso = ${IdProceso.PRESUPUESTO} AND nroProceso = ? AND fechaBaja IS NULL ORDER BY id DESC LIMIT 1`,
        [venta.nroRelacionado]
    );
    if (!Array.isArray(ventasOrigen) || ventasOrigen.length === 0)
        return `No se encontró el presupuesto Nro ${venta.nroRelacionado} al que se quiere facturar.`;

    const [lineasOrigen] = await connection.query(
        "SELECT idProducto, cantidad, precio FROM ventas_productos WHERE idVenta = ?",
        [ventasOrigen[0].id]
    );
    const [serviciosOrigen] = await connection.query(
        "SELECT idServicio, cantidad, precio FROM ventas_servicios WHERE idVenta = ?",
        [ventasOrigen[0].id]
    );

    const productosEnviados = venta.productos ?? [];
    const serviciosEnviados = venta.servicios ?? [];

    if (productosEnviados.length !== lineasOrigen.length || serviciosEnviados.length !== serviciosOrigen.length)
        return `Los ítems no coinciden con el presupuesto Nro ${venta.nroRelacionado}. Un presupuesto se factura tal cual fue aprobado.`;

    // Comparación por contenido, no por orden: el front puede reordenar la grilla.
    // El importe se compara con tolerancia de 1 centavo por el redondeo de los decimales.
    const claveProducto = (idProducto, cantidad, precio) => `${idProducto}|${cantidad}|${Number(precio).toFixed(2)}`;

    // En Factura A/B, a los clientes con lista propia se les suma el 21% sobre el precio del presupuesto (dic-2026,
    // ver PrecioItemSegunComprobante en addmod-ventas). Se admite el precio tal cual o con ese IVA, siempre el
    // MISMO criterio para toda la venta: nunca una mezcla ni otro importe.
    const esFacturaAoB = venta.idProceso === IdProceso.FACTURA
        && [TipoComprobante.FACTURA_A, TipoComprobante.FACTURA_B].includes(venta.idTipoComprobante as number);
    const factores = esFacturaAoB ? [1, 1.21] : [1];
    const coinciden = (origen: string[], enviados: string[]) => [...origen].sort().join(';') === [...enviados].sort().join(';');
    const clavesProductos = productosEnviados.map(p => claveProducto(p.idProducto, p.cantidad, p.unitario));
    const clavesServicios = serviciosEnviados.map(s => claveProducto(s.idServicio, s.cantidad, s.unitario));
    const itemsCoinciden = factores.some(f =>
        coinciden(lineasOrigen.map(l => claveProducto(l.idProducto, l.cantidad, Number(l.precio) * f)), clavesProductos)
        && coinciden(serviciosOrigen.map(s => claveProducto(s.idServicio, s.cantidad, Number(s.precio) * f)), clavesServicios));
    if (!itemsCoinciden)
        return `Los ítems no coinciden con el presupuesto Nro ${venta.nroRelacionado}. Un presupuesto se factura tal cual fue aprobado.`;

    return null;
}

// Pedido (nov-2026, caso Pedido 453 cerrado por la Factura 554, que no tenía ningún producto del
// Pedido): hasta acá facturar con tipoRelacionado=PEDIDO no validaba nada, y
// ActualizarEstadoRelacionado cierra el Pedido por nroProceso a ciegas. Se valida solo lo
// estructural: que el Pedido exista, esté abierto (Aprobado, sin baja) y sea del mismo cliente.
// NO se validan ítems ni importes: el precio de un Pedido se negocia al facturar y es habitual
// facturar con ajustes o por una parte (ver comentario de ValidarFacturacionDePresupuesto).
// Si la factura no comparte ningún producto con el Pedido se deja un log (no bloquea), para
// tener evidencia si vuelve a aparecer una relación espuria.
// null si está OK, o el mensaje de error si no.
async function ValidarFacturacionDePedido(connection, venta:Venta): Promise<string | null> {
    const esFacturaDesdePedido =
        venta.tipoRelacionado === TipoRelacionado.PEDIDO &&
        [IdProceso.FACTURA, IdProceso.COTIZACION].includes(venta.idProceso!);

    if (!esFacturaDesdePedido || !venta.nroRelacionado) return null;

    const [pedidos]: any = await connection.query(
        `SELECT id, estado, idCliente FROM ventas WHERE idProceso = ${IdProceso.PEDIDO} AND nroProceso = ? AND fechaBaja IS NULL ORDER BY id DESC LIMIT 1`,
        [venta.nroRelacionado]
    );
    if (!Array.isArray(pedidos) || pedidos.length === 0)
        return `No se encontró el pedido Nro ${venta.nroRelacionado} que se quiere facturar.`;

    const pedido = pedidos[0];

    // Un Pedido ya Facturado/Asociado no se vuelve a facturar, salvo que sea esta misma venta
    // guardándose de nuevo (editar una factura que ya quedó relacionada a él).
    if (pedido.estado !== EstadoVenta.APROBADO) {
        let yaRelacionado = false;
        if (venta.id) {
            const [previa]: any = await connection.query(
                "SELECT id FROM ventas WHERE id = ? AND nroRelacionado = ? AND tipoRelacionado = ?",
                [venta.id, venta.nroRelacionado, TipoRelacionado.PEDIDO]
            );
            yaRelacionado = Array.isArray(previa) && previa.length > 0;
        }
        if (!yaRelacionado)
            return `El pedido Nro ${venta.nroRelacionado} está ${pedido.estado}: solo se puede facturar un pedido Aprobado.`;
    }

    if (Number(pedido.idCliente ?? 0) !== Number(venta.cliente?.id ?? 0))
        return `El cliente no coincide con el del pedido Nro ${venta.nroRelacionado}. Un pedido se factura al mismo cliente con el que fue cargado.`;

    // Evidencia, no validación: el log nunca puede hacer fallar el guardado.
    try {
        const [lineasPedido]: any = await connection.query(
            "SELECT DISTINCT idProducto FROM ventas_productos WHERE idVenta = ? AND idProducto IS NOT NULL",
            [pedido.id]
        );
        const idsPedido = new Set<number>((lineasPedido ?? []).map((l: any) => Number(l.idProducto)));
        const idsFactura = (venta.productos ?? []).map(p => Number(p.idProducto)).filter(id => !!id);
        if (idsPedido.size > 0 && idsFactura.length > 0 && !idsFactura.some(id => idsPedido.has(id)))
            console.warn(`[pedido cerrado sin productos en común] pedido nro=${venta.nroRelacionado} (id=${pedido.id}) cerrado por idProceso=${venta.idProceso} del cliente ${venta.cliente?.id}: ningún producto de la venta está en el pedido`);
    } catch (errorLog) {
        console.warn('[pedido cerrado sin productos en común] no se pudo evaluar', errorLog);
    }

    return null;
}

// Nota de Empaque armada desde un Pedido (nov-2026). Reglas, con lock de la fila del Pedido:
//  1. El Pedido tiene que estar Aprobado. Excepción: re-guardado de la misma NE que ya lo relacionó
//     (el Pedido quedó Relacionado). Esto corta que dos NE tomen el mismo Pedido.
//  2. Mismo cliente que el Pedido. null si está OK, o el mensaje de error si no.
// Los ítems YA NO se validan (dic-2026): la NE puede diferir del Pedido (cantidades, talles, ítems)
// y esa diferencia queda registrada en la propia NE - ver RegistrarDiferenciasOrigen. Antes era
// copia fiel y se rechazaba con 409 cualquier cambio de ítems.
async function ValidarNotaEmpaqueDesdePedido(connection, venta: Venta): Promise<string | null> {
    const esNotaDesdePedido =
        venta.idProceso === IdProceso.NOTA_EMPAQUE && venta.tipoRelacionado === TipoRelacionado.PEDIDO;
    if (!esNotaDesdePedido || !venta.nroRelacionado) return null;

    const [pedidos]: any = await connection.query(
        `SELECT id, estado, idCliente FROM ventas WHERE idProceso = ${IdProceso.PEDIDO} AND nroProceso = ? AND fechaBaja IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE`,
        [venta.nroRelacionado]
    );
    if (!Array.isArray(pedidos) || pedidos.length === 0)
        return `No se encontró el pedido Nro ${venta.nroRelacionado} desde el que se quiere armar la nota de empaque.`;
    const pedido = pedidos[0];

    if (pedido.estado !== EstadoVenta.APROBADO) {
        let yaRelacionado = false;
        if (venta.id) {
            const [previa]: any = await connection.query(
                "SELECT id FROM ventas WHERE id = ? AND nroRelacionado = ? AND tipoRelacionado = ?",
                [venta.id, venta.nroRelacionado, TipoRelacionado.PEDIDO]
            );
            yaRelacionado = Array.isArray(previa) && previa.length > 0;
        }
        if (!yaRelacionado)
            return `El pedido Nro ${venta.nroRelacionado} está ${pedido.estado}: solo se puede armar una nota de empaque desde un pedido Aprobado.`;
    }

    if (Number(pedido.idCliente ?? 0) !== Number(venta.cliente?.id ?? 0))
        return `El cliente no coincide con el del pedido Nro ${venta.nroRelacionado}. La nota de empaque se arma para el mismo cliente del pedido.`;

    return null;
}

// Registro de diferencias de la NE contra su origen (Pedido/Presupuesto), dic-2026. Carga el
// contenido vigente del origen (el mas reciente sin baja con ese nroProceso). null si el tipo no es
// Pedido/Presupuesto o si no se encuentra; la decision de que hacer en cada caso es de
// DecidirRegistroOrigen (ventasDiferenciasOrigen.ts, pura y probada sin base).
async function CargarContenidoOrigen(connection, tipoRelacionado?: string, nroRelacionado?: number): Promise<{ origen: { tipo: string; nro: number }; contenido: Contenido } | null> {
    const idProcesoOrigen = tipoRelacionado === TipoRelacionado.PEDIDO ? IdProceso.PEDIDO
        : tipoRelacionado === TipoRelacionado.PRESUPUESTO ? IdProceso.PRESUPUESTO
        : null;
    if (idProcesoOrigen === null || !nroRelacionado) return null;
    const [filas]: any = await connection.query(
        "SELECT id, descuento, idTDescuento FROM ventas WHERE idProceso = ? AND nroProceso = ? AND fechaBaja IS NULL ORDER BY id DESC LIMIT 1",
        [idProcesoOrigen, nroRelacionado]
    );
    const idOrigen = filas?.[0]?.id;
    if (!idOrigen) return null;
    const productos = await ObtenerProductosVenta(connection, idOrigen, idProcesoOrigen);
    const servicios = await ObtenerServiciosVenta(connection, idOrigen);
    return { origen: { tipo: tipoRelacionado!, nro: Number(nroRelacionado) }, contenido: ContenidoDeVenta({ productos, servicios, descuento: filas[0].descuento, idTipoDescuento: filas[0].idTDescuento }) };
}

// Persiste, en la propia NE, si difiere de su Pedido/Presupuesto de origen y en que. Se llama dentro
// de la transaccion de AgregarBody/ModificarBody despues de guardar los items; solo actua sobre
// Notas de Empaque. Se recalcula en cada guardado. Si el origen no se encuentra no falla ni toca
// lo ya guardado.
async function RegistrarDiferenciasOrigen(connection, venta: Venta): Promise<void> {
    if (venta.idProceso !== IdProceso.NOTA_EMPAQUE || !venta.id) return;
    const origen = await CargarContenidoOrigen(connection, venta.tipoRelacionado, venta.nroRelacionado);
    const decision = DecidirRegistroOrigen({
        tipoRelacionado: venta.tipoRelacionado,
        nroRelacionado: venta.nroRelacionado,
        origen,
        actual: ContenidoDeVenta(venta),
    });
    if (decision.accion === 'omitir') return;
    const modificada = decision.accion === 'registrar' ? decision.modificada : 0;
    const diferencias = decision.accion === 'registrar' ? decision.diferencias : null;
    await connection.query(
        "UPDATE ventas SET modificadaRespectoOrigen = ?, diferenciasOrigen = ? WHERE id = ?",
        [modificada, diferencias, venta.id]
    );
}

// Entrega sin cargo (ESC, oct-2026, ver HANDOFF-entrega-sin-cargo.md): reglas estructurales y
// campos forzados del lado del backend, porque lo que arma el front es solo UI. Lanza AppError
// (VALIDACION) si la venta no cumple; si cumple, deja la venta lista para insertar.
//  - La Nota de Empaque es OPCIONAL (dic-2026, pedido del cliente: ESC y Obsequio se pueden emitir directo). Si viene
//    una NE relacionada, la validación de ítems/cliente/estado la hace ValidarFacturacionDeNotaEmpaque.
//  - D3: motivo obligatorio y dentro del enum.
//  - No genera deuda ni cobro: sin pagos, sin comprobante fiscal, impaga = 0.
//  - Se valoriza a precio de lista: sin descuento general, redondeo ni recargo por transferencia.
function NormalizarEntregaSinCargo(venta: Venta): void {
    const esObsequio = venta.idProceso === IdProceso.OBSEQUIO;
    const rechazar = (mensaje: string) => {
        throw new AppError(CodigoError.VALIDACION, mensaje, 400, { modulo: 'VentasRepository', metodo: 'NormalizarEntregaSinCargo' });
    };

    // El Obsequio no lleva motivo (D14): se limpia por si el front lo mandara.
    if (esObsequio)
        venta.motivoEntrega = undefined;
    else if (!Object.values(MotivoEntregaSinCargo).includes(venta.motivoEntrega as MotivoEntregaSinCargo))
        rechazar('Indicá el motivo de la entrega sin cargo (EMBAJADOR, EVENTO u OTRO).');

    if ((venta.pagos ?? []).length > 0)
        rechazar(`${esObsequio ? 'Un obsequio' : 'Una entrega sin cargo'} no admite pagos: no genera deuda ni cobro.`);

    if (venta.factura)
        rechazar(`${esObsequio ? 'Un obsequio' : 'Una entrega sin cargo'} no lleva comprobante fiscal.`);

    venta.idTipoComprobante = TipoComprobante.COTIZACION; // 99 = SIN_COMPROBANTE
    venta.estado = EstadoVenta.FINALIZADA;
    venta.impaga = 0;
    venta.ajuste = 0;
    venta.descuento = 0;
    venta.redondeo = 0;
}

// Obsequio (dic-2026, D10-D18): a diferencia de la ESC no mira la categoría del cliente (se puede regalar a
// cualquiera), pero exige cliente y observación (qué se regala y por qué). La NE obligatoria y los campos
// forzados los resuelve NormalizarEntregaSinCargo; la validación de la NE, ValidarFacturacionDeNotaEmpaque.
function ValidarObsequio(venta: Venta): void {
    const rechazar = (mensaje: string): never => {
        throw new AppError(CodigoError.VALIDACION, mensaje, 400, { modulo: 'VentasRepository', metodo: 'ValidarObsequio' });
    };
    if (!venta.cliente?.id) rechazar('El obsequio necesita un cliente.');
    if (!venta.observacion || !venta.observacion.trim()) rechazar('Indicá la observación del obsequio (qué se regala y por qué).');
}

// Entrega sin cargo (dic-2026): solo para clientes categoría EMBAJADOR o ACUERDO / PREMIOS
// (CATEGORIAS_CON_ENTREGA_SIN_CARGO). La categoría se lee de la base con la misma conexión; lo que manda el
// front (venta.cliente.idCategoria) no se usa. Se valida solo al emitir: la Devolución de entrega no la
// revalida, porque hay ESC emitidas antes de esta regla a clientes de otras categorías.
async function ValidarCategoriaClienteEntregaSinCargo(connection: PoolConnection, venta: Venta): Promise<void> {
    const rechazar = (mensaje: string): never => {
        throw new AppError(CodigoError.VALIDACION, mensaje, 400, { modulo: 'VentasRepository', metodo: 'ValidarCategoriaClienteEntregaSinCargo' });
    };

    if (!venta.cliente?.id) rechazar('La entrega sin cargo necesita un cliente.');
    const [filas] = await connection.query("SELECT idCategoria FROM clientes WHERE id = ?", [venta.cliente!.id]);
    const cliente = Array.isArray(filas) ? (filas as any[])[0] : undefined;
    if (!cliente) rechazar('No se encontró el cliente de la entrega sin cargo.');
    if (!CATEGORIAS_CON_ENTREGA_SIN_CARGO.includes(Number(cliente.idCategoria)))
        rechazar('La entrega sin cargo solo se puede emitir a clientes de categoría Embajador o Acuerdo.');
}

// Devolución de entrega (oct-2026, F3) y Devolución de obsequio (dic-2026, F3 del Obsequio): inversa de la ESC /
// del Obsequio, mismo camino que una NC. El proceso 9 trabaja sobre la ESC (8) y el 11 sobre el Obsequio (10).
// Reglas del backend:
//  - Referencia a una ESC existente, Finalizada, del mismo cliente y empresa (la fila de la ESC se
//    bloquea con FOR UPDATE: dos devoluciones simultáneas no pueden pasar el tope las dos).
//  - Tope: por producto+tipoItem y por servicio, lo devuelto (acumulado de devoluciones previas
//    + esta) no puede superar lo entregado. Mismo agrupado que la NC (no por idLineaTalle).
//  - Sin pagos ni comprobante fiscal; se valoriza como la ESC (el total viene del front, igual que
//    la NC: acá se valida cantidad, no precio).
//  - No toca el estado de la NE ni de la ESC (ver TIPO_RELACIONADO_ENTREGA_SIN_CARGO).
async function ValidarYNormalizarDevolucionEntrega(connection, venta: Venta): Promise<void> {
    const rechazar = (mensaje: string): never => {
        throw new AppError(CodigoError.VALIDACION, mensaje, 400, { modulo: 'VentasRepository', metodo: 'ValidarYNormalizarDevolucionEntrega' });
    };

    // Qué se devuelve: la ESC (proceso 9) o el Obsequio (proceso 11). `nombre` se usa solo en los mensajes.
    const esObsequio = venta.idProceso === IdProceso.DEVOLUCION_OBSEQUIO;
    const origen = esObsequio
        ? { idProceso: IdProceso.OBSEQUIO, tipoRelacionado: TIPO_RELACIONADO_OBSEQUIO, devolucion: 'devolución de obsequio', nombre: 'obsequio', idDevolucion: IdProceso.DEVOLUCION_OBSEQUIO }
        : { idProceso: IdProceso.ENTREGA_SIN_CARGO, tipoRelacionado: TIPO_RELACIONADO_ENTREGA_SIN_CARGO, devolucion: 'devolución de entrega', nombre: 'entrega sin cargo', idDevolucion: IdProceso.DEVOLUCION_ENTREGA };

    if (venta.tipoRelacionado !== origen.tipoRelacionado || !venta.nroRelacionado)
        rechazar(`Una ${origen.devolucion} se emite sobre ${esObsequio ? 'un' : 'una'} ${origen.nombre} existente.`);
    if ((venta.pagos ?? []).length > 0) rechazar(`Una ${origen.devolucion} no admite pagos.`);
    if (venta.factura) rechazar(`Una ${origen.devolucion} no lleva comprobante fiscal.`);

    const [filas] = await connection.query(
        "SELECT id, nroProceso, idCliente, idEmpresa, estado, motivoEntrega FROM ventas WHERE nroProceso = ? AND idProceso = ? AND fechaBaja IS NULL FOR UPDATE",
        [venta.nroRelacionado, origen.idProceso]
    );
    const esc = Array.isArray(filas) ? filas[0] : undefined;
    if (!esc) rechazar(`No se encontró ${esObsequio ? 'el' : 'la'} ${origen.nombre} Nro ${venta.nroRelacionado}.`);
    if (esc.estado !== EstadoVenta.FINALIZADA) rechazar(`${esObsequio ? 'El' : 'La'} ${origen.nombre} Nro ${venta.nroRelacionado} está ${esc.estado}: no admite devoluciones.`);
    if (Number(esc.idCliente) !== Number(venta.cliente?.id))
        rechazar(`El cliente no coincide con el ${esObsequio ? 'del' : 'de la'} ${origen.nombre} Nro ${venta.nroRelacionado}.`);
    if (Number(esc.idEmpresa) !== Number(venta.idEmpresa))
        rechazar(`La empresa no coincide con la ${esObsequio ? 'del' : 'de la'} ${origen.nombre} Nro ${venta.nroRelacionado}.`);

    const clave = (id: any, tipoItem: any) => `${id}|${tipoItem ?? ''}`;
    const sumar = (mapa: Map<string, number>, k: string, cant: any) => mapa.set(k, (mapa.get(k) ?? 0) + (Number(cant) || 0));

    const entregado = new Map<string, number>();
    const [prodsEsc] = await connection.query(
        "SELECT idProducto, tipoItem, SUM(cantidad) cantidad FROM ventas_productos WHERE idVenta = ? GROUP BY idProducto, tipoItem", [esc.id]);
    for (const r of prodsEsc as any[]) sumar(entregado, clave(r.idProducto, r.tipoItem), r.cantidad);
    const entregadoServ = new Map<number, number>();
    const [servsEsc] = await connection.query(
        "SELECT idServicio, SUM(cantidad) cantidad FROM ventas_servicios WHERE idVenta = ? GROUP BY idServicio", [esc.id]);
    for (const r of servsEsc as any[]) entregadoServ.set(Number(r.idServicio), Number(r.cantidad) || 0);

    const previas = await ObtenerCantidadesAcreditadasPorTipo(
        connection, esc.nroProceso, origen.tipoRelacionado, [TipoComprobante.COTIZACION], origen.idDevolucion);
    const devuelto = new Map<string, number>();
    for (const p of previas.productos ?? []) sumar(devuelto, clave(p.idProducto, p.tipoItem), p.cantidad);
    const devueltoServ = new Map<number, number>();
    for (const s of previas.servicios ?? []) devueltoServ.set(Number(s.idServicio), Number(s.cantidad) || 0);

    const ahora = new Map<string, number>();
    for (const p of venta.productos ?? []) sumar(ahora, clave(p.idProducto, p.tipoItem), p.cantidad);
    const ahoraServ = new Map<number, number>();
    for (const sv of venta.servicios ?? []) ahoraServ.set(Number(sv.idServicio), (ahoraServ.get(Number(sv.idServicio)) ?? 0) + (Number(sv.cantidad) || 0));

    const hayItems = [...ahora.values(), ...ahoraServ.values()].some(c => c > 0);
    if (!hayItems) rechazar(`La ${origen.devolucion} no tiene ítems para devolver.`);

    const EPS = 0.0001;
    for (const [k, cant] of ahora) {
        if (cant <= 0) continue;
        const max = entregado.get(k);
        if (max === undefined) rechazar(`La devolución incluye un producto que no figura ${esObsequio ? 'en el' : 'en la'} ${origen.nombre}.`);
        const disponible = (max as number) - (devuelto.get(k) ?? 0);
        if (cant > disponible + EPS)
            rechazar(`La cantidad a devolver supera lo entregado y no devuelto ${esObsequio ? 'del' : 'de la'} ${origen.nombre} Nro ${venta.nroRelacionado} (disponible: ${disponible}, a devolver: ${cant}).`);
    }
    for (const [id, cant] of ahoraServ) {
        if (cant <= 0) continue;
        const max = entregadoServ.get(id);
        if (max === undefined) rechazar(`La devolución incluye un servicio que no figura ${esObsequio ? 'en el' : 'en la'} ${origen.nombre}.`);
        const disponible = (max as number) - (devueltoServ.get(id) ?? 0);
        if (cant > disponible + EPS)
            rechazar(`La cantidad de servicios a devolver supera lo entregado y no devuelto ${esObsequio ? 'del' : 'de la'} ${origen.nombre} Nro ${venta.nroRelacionado}.`);
    }

    venta.idTipoComprobante = TipoComprobante.COTIZACION; // 99
    venta.estado = EstadoVenta.FINALIZADA;
    venta.impaga = 0;
    venta.ajuste = 0;
    venta.descuento = 0;
    venta.redondeo = 0;
    venta.motivoEntrega = esc.motivoEntrega ?? undefined;
}

// Valida que una Factura/Cotización que se genera desde una Nota de Empaque (NE) sea una
// conversión FIEL de la NE aprobada (oct-2026, la NE es el paso de control previo a
// facturar). Dos reglas, ambas del lado del backend porque el bloqueo del front es solo UI:
//  1. La NE tiene que estar Aprobada (controlada). Excepción: re-guardado de una venta que
//     YA estaba relacionada a esa NE (queda Asociada/Facturada y no es un error).
//     Esto además corta la doble facturación de una NE ya Facturada.
//  2. Mismo cliente que la NE, y mismos ítems: producto + cantidad + distribución por talle, y mismos servicios con su
//     cantidad. NO se compara el precio: la factura recalcula el `unitario` según el tipo de
//     comprobante (IVA sumado para A/B en mayoristas, ver RecalcularPreciosSegunComprobante en
//     el front), así que difiere legítimamente del de la NE; y en una Factura el precio no es
//     editable en pantalla. La línea de recargo por transferencia (se agrega al elegir el
//     método de pago, no existe en la NE) se excluye de la comparación.
async function ValidarFacturacionDeNotaEmpaque(connection, venta:Venta): Promise<string | null> {
    const esFacturaDesdeNota =
        venta.tipoRelacionado === TipoRelacionado.NOTA_EMPAQUE &&
        [IdProceso.FACTURA, IdProceso.COTIZACION, IdProceso.ENTREGA_SIN_CARGO, IdProceso.OBSEQUIO].includes(venta.idProceso!);

    if (!esFacturaDesdeNota || !venta.nroRelacionado) return null;

    const [notas]: any = await connection.query(
        `SELECT id, estado, idCliente, idEmpresa, idTComprobante FROM ventas WHERE idProceso = ${IdProceso.NOTA_EMPAQUE} AND nroProceso = ? AND fechaBaja IS NULL ORDER BY id DESC LIMIT 1`,
        [venta.nroRelacionado]
    );
    if (!Array.isArray(notas) || notas.length === 0)
        return `No se encontró la nota de empaque Nro ${venta.nroRelacionado} que se quiere facturar.`;

    const nota = notas[0];

    // Adelantos (oct-2026, F3): una NE con adelantos vinculados se factura con una Factura fiscal (A/B/C)
    // por el SALDO. Desde nov-2026 también puede cerrarse con una Cotización cuando los adelantos cubren
    // el total (una factura fiscal por $0 no se puede emitir en ARCA): esa Cotización lleva el adelanto
    // como línea negativa y queda en $0 (ver más abajo). La Entrega sin cargo no cobra el adelanto: se
    // bloquea (para usarla hay que desvincular los adelantos de la nota).
    const adelantosNE = await AdelantosDeNE(connection, nota.id);
    if (adelantosNE.length > 0 && venta.idProceso !== IdProceso.FACTURA && venta.idProceso !== IdProceso.COTIZACION)
        return `La nota de empaque Nro ${venta.nroRelacionado} tiene adelantos facturados vinculados: solo se puede facturar con comprobante fiscal (Factura A/B/C) o cerrar con Cotización si los adelantos cubren el total. Para hacer una entrega sin cargo o un obsequio, desvinculá primero los adelantos en la nota.`;
    const cierreConAdelantos = adelantosNE.length > 0 && venta.idProceso === IdProceso.COTIZACION;

    if (nota.estado !== EstadoVenta.APROBADA) {
        let yaRelacionada = false;
        if (venta.id) {
            const [previa]: any = await connection.query(
                "SELECT id FROM ventas WHERE id = ? AND nroRelacionado = ? AND tipoRelacionado = ?",
                [venta.id, venta.nroRelacionado, TipoRelacionado.NOTA_EMPAQUE]
            );
            yaRelacionada = Array.isArray(previa) && previa.length > 0;
        }
        if (!yaRelacionada)
            return `La nota de empaque Nro ${venta.nroRelacionado} está ${nota.estado}: solo se puede facturar una nota de empaque Aprobada.`;
    }

    // Mismo cliente que la nota controlada (el front también bloquea el selector).
    if (Number(nota.idCliente ?? 0) !== Number(venta.cliente?.id ?? 0))
        return `El cliente no coincide con el de la nota de empaque Nro ${venta.nroRelacionado}. Una nota de empaque se factura al mismo cliente con el que fue cargada y aprobada: si hay que cambiarlo, modifique la nota y vuelva a aprobarla.`;

    const mensajeItems = `Los ítems no coinciden con la nota de empaque Nro ${venta.nroRelacionado}. Una nota de empaque se factura tal cual fue aprobada: si hay que cambiar algo, modifique la nota y vuelva a aprobarla.`;

    const [lineasOrigen]: any = await connection.query(
        "SELECT idProducto, descripcion, cantidad, t1, t2, t3, t4, t5, t6, t7, t8, t9, t10 FROM ventas_productos WHERE idVenta = ?",
        [nota.id]
    );
    const [serviciosOrigen]: any = await connection.query(
        "SELECT idServicio, cantidad FROM ventas_servicios WHERE idVenta = ?",
        [nota.id]
    );

    // Líneas derivadas (no existen en la NE): recargo por transferencia y adelanto aplicado.
    const esRecargo = (l: any) => (l.descripcion ?? '') === DESCRIPCION_ITEM_RECARGO_TRANSFERENCIA
        || (l.descripcion ?? '') === DESCRIPCION_ITEM_ADELANTO;
    const origen = (lineasOrigen as any[]).filter(l => !esRecargo(l));
    const enviados = (venta.productos ?? [] as any[]).filter((p: any) => !esRecargo(p));
    const serviciosEnviados = venta.servicios ?? [];

    if (enviados.length !== origen.length || serviciosEnviados.length !== (serviciosOrigen as any[]).length)
        return mensajeItems;

    // Comparación por contenido, no por orden: el front puede reordenar la grilla.
    const claveProducto = (x: any) => {
        const talles = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => Number(x[`t${i}`] ?? 0)).join(',');
        return `${x.idProducto ?? 'null'}|${Number(x.cantidad ?? 0)}|${talles}`;
    };
    const esperados = new Map<string, number>();
    for (const l of origen) {
        const k = claveProducto(l);
        esperados.set(k, (esperados.get(k) ?? 0) + 1);
    }
    for (const p of enviados) {
        const k = claveProducto(p);
        const restantes = esperados.get(k);
        if (!restantes) return mensajeItems;
        esperados.set(k, restantes - 1);
    }

    const claveServicio = (x: any) => `${x.idServicio ?? 'null'}|${Number(x.cantidad ?? 0)}`;
    const esperadosServicio = new Map<string, number>();
    for (const s of serviciosOrigen as any[]) {
        const k = claveServicio(s);
        esperadosServicio.set(k, (esperadosServicio.get(k) ?? 0) + 1);
    }
    for (const s of serviciosEnviados) {
        const k = claveServicio(s);
        const restantes = esperadosServicio.get(k);
        if (!restantes) return mensajeItems;
        esperadosServicio.set(k, restantes - 1);
    }

    // Adelantos: la línea negativa tiene que existir (una sola) si y solo si la NE tiene adelantos, y
    // restar EXACTAMENTE lo adelantado (el snapshot de ventas_adelantos manda, no lo que diga el front).
    // El resto del total sigue el criterio de siempre (los precios de la factura no se recomparan).
    const redondear2 = (n: number) => Math.round(n * 100) / 100;
    const lineasAdelanto = (venta.productos ?? [] as any[]).filter((p: any) => (p.descripcion ?? '') === DESCRIPCION_ITEM_ADELANTO);

    if (adelantosNE.length === 0) {
        return lineasAdelanto.length > 0
            ? `La nota de empaque Nro ${venta.nroRelacionado} no tiene adelantos vinculados: la factura no puede llevar una línea de adelanto aplicado.`
            : null;
    }

    // Cierre con Cotización (nov-2026): los adelantos tienen que cubrir todo lo que se entrega. La línea de
    // adelanto resta lo que vale la Cotización (no puede ser más de lo adelantado) y el total queda en $0.
    if (cierreConAdelantos) {
        for (const a of adelantosNE) {
            if (Number(a.idEmpresa) !== Number(venta.idEmpresa))
                return `El adelanto Nro ${a.nroProceso} se facturó con otra empresa (${a.empresa ?? a.idEmpresa}): la cotización de cierre tiene que ser de la misma empresa que el adelanto.`;
        }
        const adelantado = redondear2(adelantosNE.reduce((acc, a) => acc + Number(a.total ?? 0), 0));
        if (lineasAdelanto.length !== 1)
            return `La cotización de cierre tiene que llevar una sola línea de adelanto aplicado.`;
        const aplicado = redondear2(-Number(lineasAdelanto[0].total ?? 0));
        if (aplicado < -0.01 || aplicado > adelantado + 0.01)
            return `El adelanto aplicado ($${aplicado}) no puede superar lo adelantado ($${adelantado}).`;
        if (Math.abs(redondear2(Number(venta.total ?? 0))) >= 0.01)
            return `Los adelantos no cubren el total de la nota de empaque Nro ${venta.nroRelacionado}: la cotización de cierre tiene que quedar en $0. Si queda saldo, facturalo con Factura A/B/C.`;
        return null;
    }

    for (const a of adelantosNE) {
        if (Number(a.idEmpresa) !== Number(venta.idEmpresa))
            return `El adelanto Nro ${a.nroProceso} se facturó con otra empresa (${a.empresa ?? a.idEmpresa}): el saldo tiene que facturarse con la misma empresa que el adelanto.`;
        if (Number(a.tipoFactura) !== Number(venta.idTipoComprobante))
            return `El adelanto Nro ${a.nroProceso} se facturó con otro tipo de comprobante: el saldo tiene que facturarse con el mismo comprobante que el adelanto.`;
    }

    const totalAdelantos = redondear2(adelantosNE.reduce((acc, a) => acc + Number(a.total ?? 0), 0));
    if (lineasAdelanto.length !== 1)
        return `La factura del saldo tiene que llevar una sola línea de adelanto aplicado por $${totalAdelantos}.`;

    const montoLinea = redondear2(Number(lineasAdelanto[0].total ?? 0));
    if (Math.abs(montoLinea + totalAdelantos) > 0.01)
        return `El adelanto aplicado ($${montoLinea}) no coincide con lo adelantado ($${totalAdelantos}): el saldo tiene que descontar exactamente los adelantos vinculados a la nota.`;

    if (redondear2(Number(venta.total ?? 0)) < 0.01)
        return `Los adelantos cubren el total de la nota de empaque Nro ${venta.nroRelacionado}: no queda saldo para facturar.`;

    return null;
}

// Resuelve el costo unitario (promedio ponderado) de una línea de venta a partir del
// costo cargado por talle en talles_producto (B4-209, Fase 2 - ver handoff). Reusa
// analizarTalle() del informe de conciliación (excelConciliacionService.ts) para no
// duplicar el criterio de qué es una línea "desglosada" vs "sin desglose": si mañana
// cambia esa definición en el informe, este cálculo la sigue automáticamente.
//
// No inventa nada: si ningún talle involucrado tiene costo cargado, devuelve null (no 0).
// Si la línea mezcla talles con y sin costo cargado (carga parcial del catálogo, algo
// transitorio mientras se completa el maestro), promedia solo sobre los que sí tienen -
// no trata al resto como costo cero.
async function ResolverCostoUnitarioLinea(producto): Promise<number | null> {
    const tallesProducto = await ProductosRepo.ObtenerTallesProducto(producto.idProducto);
    if (!Array.isArray(tallesProducto) || !tallesProducto.length) return null;

    const costoPorTalle = new Map<string, number | undefined>(
        tallesProducto.map((tp: any) => [tp.talle, tp.costo])
    );

    const cantidadesPorPosicion = [
        producto.t1, producto.t2, producto.t3, producto.t4, producto.t5,
        producto.t6, producto.t7, producto.t8, producto.t9, producto.t10
    ];
    // Mismo fix que excelConciliacionService.ts (21/09/2026): t1..t10 son posiciones de la
    // grilla completa del producto, no del orden de producto.tallesSeleccionados. tallesProducto
    // ya viene ordenado por tp.ubicacion ASC (ver ObtenerTallesProducto) - reconstruimos la
    // grilla completa a partir de esa ubicación real en vez de asumir que coincide con el orden
    // de llegada del array.
    const grillaTalle: string[] = [];
    for (const tp of tallesProducto) {
        if (tp.ubicacion != null && tp.talle) grillaTalle[tp.ubicacion - 1] = tp.talle;
    }
    const info = analizarTalle(producto.tallesSeleccionados, cantidadesPorPosicion, producto.cantidad, grillaTalle);

    const promediar = (pares: { talle: string; cantidad: number }[]): number | null => {
        // Ponderado por cantidad. Funciona igual de bien con cantidades negativas (línea
        // de Nota de Crédito): todas comparten signo, así que el promedio da el mismo
        // costo por unidad, positivo, tal como espera §5 del handoff (el signo lo aporta
        // después la cantidad al multiplicar en el informe, acá no se lo pisa).
        let sumaCosto = 0, sumaCantidadConCosto = 0;
        for (const { talle, cantidad } of pares) {
            const costo = costoPorTalle.get(talle);
            if (costo != null) {
                sumaCosto += costo * cantidad;
                sumaCantidadConCosto += cantidad;
            }
        }
        if (sumaCantidadConCosto === 0) return null;
        return Math.round((sumaCosto / sumaCantidadConCosto) * 100) / 100;
    };

    switch (info.tipo) {
        case 'desglosado':
            return promediar(info.grupos);

        case 'unico': {
            const costo = costoPorTalle.get(info.talle);
            return costo != null ? Math.round(costo * 100) / 100 : null;
        }

        case 'sin_desglose': {
            // No se sabe cuántas unidades son de cada talle (t1..t10 vacío) - promedio
            // simple entre los talles involucrados, sin ponderar por cantidad, tal como
            // pide §5 del handoff. Si todos comparten costo da lo mismo que un promedio
            // ponderado; si difieren, es la mejor aproximación sin inventar un reparto.
            const etiquetas = info.talle.split(',').map(t => t.trim()).filter(t => t.length > 0);
            const costos = etiquetas
                .map(t => costoPorTalle.get(t))
                .filter((c): c is number => c != null);
            if (!costos.length) return null;
            return Math.round((costos.reduce((a, b) => a + b, 0) / costos.length) * 100) / 100;
        }

        case 'vacio':
        default:
            return null;
    }
}

// resolverCosto: true solo cuando la línea nace en esta transacción (Agregar - venta
// nueva). En Modificar() se pasa false a propósito: esa función borra y reinserta TODAS
// las líneas de la venta en cada guardado, incluso sobre una venta ya facturada (no hay
// ningún guard que lo impida). Recalcular ahí pisaría el costo del momento de facturar
// con el costo ACTUAL del maestro en cualquier edición posterior (ej. registrar un pago
// más tarde), violando la decisión de que el margen de una venta ya facturada no se
// mueve. Día que se implemente el round-trip de costoUnitario a través del front (cargar
// el valor ya persistido y reenviarlo sin tocar), Modificar puede empezar a preservarlo
// en vez de dejarlo en null - ver nota en la migración 20260920120000.
async function InsertProductoVenta(connection, producto, resolverCosto: boolean): Promise<void> {
    try {
        const consulta = " INSERT INTO ventas_productos(idVenta, idProducto, tipoItem, descripcion, idLineaTalle, cantidad, precio, precioLista, total, importeDescuento, talles, t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, costoUnitario) " +
                         " VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
        // precioLista = producto.precio (precio de lista calculado por calcularPrecioCliente en el
        // front, previo a cualquier edición manual). producto.unitario es el precio final cobrado,
        // que puede diferir si el vendedor lo editó (ver permiteEditarPrecio en addmod-ventas).
        // importeDescuento: monto de descuento ($) ya aplicado a esta línea, calculado en el front
        // respetando el topeDescuento del producto (ver aplicarDescuentoAItems en addmod-ventas).
        // Se persiste porque el tope no se guarda en ningún lado; sin esto, listado-ventas no puede
        // reconstruir correctamente el descuento al volver a mostrar la venta.
        // tipoItem: se normaliza server-side a CATALOGO si el front no lo manda, que es
        // el comportamiento histórico de toda línea existente. Nunca se confía en un
        // string arbitrario del body: cualquier valor distinto de PRESUPUESTO cae a
        // CATALOGO, porque de este campo depende si la línea mueve stock.
        // descripcion: solo tiene sentido para líneas no catalogadas (para el catálogo el
        // nombre sale del JOIN, y guardarlo duplicado invita a que se desincronicen).
        const esItemPresupuesto = producto.tipoItem === TipoItemVenta.PRESUPUESTO;
        const tipoItem = esItemPresupuesto ? TipoItemVenta.PRESUPUESTO : TipoItemVenta.CATALOGO;
        const descripcion = esItemPresupuesto ? (producto.descripcion ?? producto.nomProducto ?? null) : null;

        // Un ítem no catalogado (PRESUPUESTO) no tiene talles_producto detrás - nunca tiene costo.
        const costoUnitario = (resolverCosto && tipoItem === TipoItemVenta.CATALOGO)
            ? await ResolverCostoUnitarioLinea(producto)
            : null;

        const parametros = [producto.idVenta, producto.idProducto, tipoItem, descripcion, producto.idLineaTalle, producto.cantidad, producto.unitario, producto.precio, producto.total, producto.importeDescuento ?? 0, producto.tallesSeleccionados, producto.t1, producto.t2, producto.t3, producto.t4, producto.t5, producto.t6, producto.t7, producto.t8, producto.t9, producto.t10, costoUnitario];
        await connection.query(consulta, parametros);
    } catch (error) {
        throw error;
    }
}

async function InsertServicioVenta(connection, pago): Promise<void> {
    try {
        const consulta = " INSERT INTO ventas_servicios(idVenta, idServicio, cantidad, precio, precioLista, total, importeDescuento) " +
                         " VALUES(?, ?, ?, ?, ?, ?, ?) ";
        // importeDescuento: ver comentario equivalente en InsertProductoVenta.
        // precioLista = pago.precio: precio de catálogo ancla (sin IVA ni % de lista), espejo de
        // ventas_productos.precioLista. Sin esto, al facturar una NE/Pedido/Presupuesto el servicio
        // volvía sin ancla y el front no le sumaba el 21% en Factura A/B (oct-2026).
        const parametros = [pago.idVenta, pago.idServicio, pago.cantidad, pago.unitario, pago.precio ?? null, pago.total, pago.importeDescuento ?? 0];
        await connection.query(consulta, parametros);
    } catch (error) {
        throw error;
    }
}

async function InsertHistorialVenta(connection, historial): Promise<void> {
    try {
        const consulta = " INSERT INTO ventas_historial(idVenta, procActual, procAnterior, fecha, hora) " +
                         " VALUES(?, ?, ?, ?, ?) ";
        const parametros = [historial.idVenta, historial.procActual, historial.procAnterior, require('moment')().format('YYYY-MM-DD'), require('moment')().format('HH:mm')];
        await connection.query(consulta, parametros);
    } catch (error) {
        throw error;
    }
}

async function InsertRecibo(connection, recibo) {
    const consulta = `
        INSERT INTO recibos (idCliente, fecha, hora, ptoVenta, total)
        VALUES (?, CURRENT_DATE, CURRENT_TIME, ?, ?)
    `;
    const [result] = await connection.execute(consulta, [
        recibo.idCliente,
        recibo.ptoVenta,
        recibo.total
    ]);
    return result.insertId;
}

async function InsertPagoVenta(connection, pago): Promise<number> {
    try {
        // Invariante: un pago tipo CUENTA_CORRIENTE nunca puede quedar con un
        // recibo real (no es plata real todavía, ver RegistrarMovimientosVenta
        // más arriba - CC no genera movimiento de fondo). Se fuerza acá, en el
        // único punto de inserción a ventas_pagos, en vez de confiar en que cada
        // call site (ProcesarCobroVenta, Modificar, etc.) arme bien el idRecibo.
        // Bug real que motivó esto: recibos indebidos en Venta #87 (empresa 6) y
        // #98 (empresa 5), y Venta #109 (Club Náutico San Isidro) con impaga mal
        // calculado por el mismo desacople - corregido 07/2026.
        const { tipo } = await GetMetodoPago(connection, pago.idMetodo);
        AsegurarMetodoCobroCliente(tipo, pago.idMetodo);
        const idRecibo = tipo === 'CUENTA_CORRIENTE' ? null : pago.idRecibo;

        const consulta = " INSERT INTO ventas_pagos(idVenta, idMetodo, idRecibo, monto) " +
                         " VALUES(?, ?, ?, ?) ";
        const parametros = [pago.idVenta, pago.idMetodo, idRecibo, pago.monto];
        const [result] = await connection.query(consulta, parametros);
        return result.insertId;
    } catch (error) {
        throw error;
    }
}

// F3 - HANDOFF blindaje facturacion y logs (sec. F3.2: "InsertFacturaVenta pasa a
// guardar cuitEmisor"). Se resuelve via empresas.cuil por idEmpresa en vez de confiar en
// que el caller lo haya puesto en `factura`: es la misma fuente que usa el backfill de la
// migracion 20260929120000, y no depende de que el front ya mande cuitEmisor en el payload.
async function InsertFacturaVenta(connection, factura, idEmpresa: number): Promise<void> {
    try {
        const [empresaRows]: any = await connection.query('SELECT cuil FROM empresas WHERE id = ?', [idEmpresa]);
        const cuitEmisor = empresaRows?.[0]?.cuil ?? null;

        const consulta = " INSERT INTO ventas_factura(idVenta, cae, caeVto, ticket, tipoFactura, neto, iva, dni, tipoDni, ptoVenta, condReceptor, tipoRelacionado, ticketRelacionado, ptoVentaRelacionado, cuitEmisor) " +
                         " VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ";
        const asociado = factura.comprobanteAsociado ?? {};
        const parametros = [
            factura.idVenta,
            factura.cae,
            require('moment')(factura.caeVto).format('YYYY-MM-DD'),
            factura.ticket,
            factura.tipoComprobante,
            factura.neto,
            factura.iva,
            factura.dni,
            factura.tipoDni,
            factura.ptoVenta,
            factura.condReceptor,
            asociado.tipo ?? null,
            asociado.numero ?? null,
            asociado.puntoVenta ?? null,
            cuitEmisor
        ];
        await connection.query(consulta, parametros);
    } catch (error) {
        throw error;
    }
}
//#endregion

export const VentasRepo = new VentasRepository();
