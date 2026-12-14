import moment from 'moment';
import db from '../db';
import { ResultSetHeader } from 'mysql2';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { CuentaCorriente, VentasClienteCuenta } from '../models/CuentaCorriente';
import { MovimientoFondo } from '../models/MovimientoFondo';
import { GetMetodoPago, AsegurarMetodoCobroCliente, GetIdFondoValoresAcreditar, GetIdFondoRetenciones, InsertValorAcreditar, InsertCheque, InsertRetencion } from './ventasRepository';
import { SQL_PROCESOS_CON_SALDO, SQL_PROCESOS_SIN_CARGO_Y_DEVOLUCION, SQL_PROCESOS_DEVOLUCION_SIN_CARGO, SQL_IMPORTE_SIN_CARGO, IdProceso, TIPO_RELACIONADO_ENTREGA_SIN_CARGO, TIPO_RELACIONADO_OBSEQUIO } from '../models/ventaEstados';

// Retención sufrida (Ganancias/IIBB/SUSS) al cobrar. Hoy solo se habilita en la UI
// para el método CHEQUE, pero vive desacoplada de `cheque` a propósito: es un
// atributo del pago/cobro, no del instrumento - el día que se habilite para otro
// método, este mismo campo se reutiliza sin tocar el modelo. Ver
// 20260705120000_create_retenciones.js.
interface RetencionDTO {
  tipo: string;    // 'GANANCIAS' | 'IIBB' | 'SUSS'
  importe: number;
}

interface pagoDTO {
  idMetodo: number;
  monto: number;
  cheque?: any; // datos del cheque cuando el método es de tipo CHEQUE
  retencion?: RetencionDTO;
}

interface EntregaDineroVentaDTO {
  idCaja:number;
  idCliente: number;
  idVenta: number;
  totalDeuda: number;
  pagos: pagoDTO[]
}

interface EntregaDineroDTO {
  idCaja:number;
  idCliente: number;
  idEmpresa: number;
  idMetodo: number;
  monto: number;
  observaciones: string;
  cheque?: any; // datos del cheque cuando el método es de tipo CHEQUE
  retencion?: RetencionDTO;
}

// Ver HANDOFF-dar-de-baja-recibo.md para el diseño completo de DarBajaRecibo.
interface DarBajaReciboDTO {
  idRecibo: number;
  motivo: string;
  idCaja: number;
}


class CuentasRepository{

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

            const cuentas:CuentaCorriente[] = [];
    
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];
                    
                    let cuenta:CuentaCorriente = new CuentaCorriente();
                    cuenta.cliente = row['cliente'];
                    cuenta.idCliente = row['idCliente'];
                    cuenta.debe = parseFloat(row['debe']);
                    cuenta.haber = parseFloat(row['haber']);
                    cuenta.saldo = parseFloat(row['saldo']);
                    cuenta.estado = row['estado'];
                    cuenta.ultimoMovimiento = row['ultimoMovimiento'];                   
                    cuentas.push(cuenta);
                }
            }
    
            return {total:resultado[0][0].total, registros:cuentas};

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Export a Excel: mismos filtros que Obtener() (nombre, condicionIva,
    // condicionPago, documento), sin paginado, y solo cuentas que NO están al
    // día (Debe o A Favor) - ver HAVING saldo <> 0 en ObtenerQueryParaExcel.
    async ObtenerParaExcel(filtros:any){
        const connection = await db.getConnection();

        try {
            const query = await ObtenerQueryParaExcel(filtros);
            const [rows] = await connection.query(query);

            const cuentas:any[] = [];

            if (Array.isArray(rows)) {
                for (const row of rows as any[]) {
                    cuentas.push({
                        CodCliente: row['idCliente'],
                        Cliente: row['cliente'],
                        Debe: parseFloat(row['debe']),
                        Haber: parseFloat(row['haber']),
                        Saldo: parseFloat(row['saldo']),
                        Estado: row['estado'],
                        UltimoMovimiento: row['ultimoMovimiento']
                    });
                }
            }

            return cuentas;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerVentasCliente(filtros:any){
        const connection = await db.getConnection();
        
        try {
            //Obtengo la query segun los filtros
            let queryRegistros = await ObtenerQueryVentasCliente(filtros,false);
            let queryTotal = await ObtenerQueryVentasCliente(filtros,true);

            //Obtengo la lista de registros y el total
            const [rows] = await connection.query(queryRegistros);
            const resultado = await connection.query(queryTotal);

            const ventas:VentasClienteCuenta[] = [];
    
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];
                    
                    let venta:VentasClienteCuenta = new VentasClienteCuenta();
                    venta.id = row['id'];
                    venta.nroProceso = row['nroProceso'];
                    venta.proceso = row['proceso'];
                    venta.fecha = row['fecha'];
                    venta.comprobante = row['comprobante'];
                    venta.tipo = row['tipo'];
                    venta.debe = parseFloat(row['debe']);
                    venta.haber = parseFloat(row['haber']);
                    venta.saldo = parseFloat(row['saldo']);
                    venta.estado = row['estado'];     
                    venta.referencia = row['referencia'];
                    venta.observaciones = row['observaciones'];
                    venta.sinCargo = parseFloat(row['sinCargo']) || 0;
                   
                    ventas.push(venta);
                }
            }

            return {total:resultado[0][0].total, registros:ventas};

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Solapa "Entregas sin cargo" de la cuenta corriente (F4.2). Es informativa y va APARTE del
    // extracto: las entregas sin cargo no tienen Debe/Haber ni mueven el saldo (no figuran en
    // SQL_PROCESOS_CON_SALDO). Una fila por entrega (idProceso 8) con total, devuelto (suma de sus
    // devoluciones vigentes, sin importar la fecha de la devolución, igual que F4.3) y neto.
    // El rango de fechas filtra por fecha de la entrega; los totales del período suman las mismas
    // filas del filtro (no solo la página).
    async ObtenerEntregasSinCargoCliente(filtros:any){
        const connection = await db.getConnection();

        try {
            const idCliente = Number(filtros?.cliente) || 0;
            if (!idCliente) return { total: 0, registros: [], totales: { entregado: 0, devuelto: 0, neto: 0 } };

            let filtro = ` AND v.idCliente = ${idCliente}`;
            if (filtros?.fechas?.length === 2 && filtros.fechas[0] && filtros.fechas[1]) {
                const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
                const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');
                filtro += ` AND v.fecha >= '${desde}' AND v.fecha < '${hasta}'`;
            }

            const pagina = Math.max(Number(filtros?.pagina) || 1, 1);
            const tamanio = Math.min(Math.max(Number(filtros?.tamanioPagina) || 10, 1), 200);

            const base = `
                SELECT
                    v.id, v.idProceso, v.nroProceso, v.fecha, v.motivoEntrega, v.observacion,
                    IFNULL(v.total, 0) AS total,
                    IFNULL((
                        SELECT SUM(d.total) FROM ventas d
                        WHERE d.idProceso = IF(v.idProceso = ${IdProceso.OBSEQUIO}, ${IdProceso.DEVOLUCION_OBSEQUIO}, ${IdProceso.DEVOLUCION_ENTREGA}) AND d.fechaBaja IS NULL
                            AND d.tipoRelacionado = IF(v.idProceso = ${IdProceso.OBSEQUIO}, '${TIPO_RELACIONADO_OBSEQUIO}', '${TIPO_RELACIONADO_ENTREGA_SIN_CARGO}')
                            AND d.nroRelacionado = v.nroProceso AND d.idCliente = v.idCliente
                    ), 0) AS devuelto
                FROM ventas v
                WHERE v.idProceso IN (${IdProceso.ENTREGA_SIN_CARGO}, ${IdProceso.OBSEQUIO}) AND v.fechaBaja IS NULL
                    ${filtro}`;

            const [rows] = await connection.query<any[]>(
                `${base} ORDER BY v.fecha DESC, v.id DESC LIMIT ${tamanio} OFFSET ${(pagina - 1) * tamanio}`);
            const [tot] = await connection.query<any[]>(
                `SELECT COUNT(*) AS cantidad, IFNULL(SUM(t.total), 0) AS entregado, IFNULL(SUM(t.devuelto), 0) AS devuelto
                 FROM (${base}) t`);

            const entregado = parseFloat(tot[0].entregado) || 0;
            const devuelto = parseFloat(tot[0].devuelto) || 0;

            return {
                total: Number(tot[0].cantidad) || 0,
                registros: rows.map(r => {
                    const total = parseFloat(r.total) || 0;
                    const dev = parseFloat(r.devuelto) || 0;
                    return {
                        id: r.id,
                        idProceso: r.idProceso,
                        nroProceso: r.nroProceso,
                        fecha: r.fecha,
                        motivoEntrega: r.motivoEntrega,
                        observacion: r.observacion,
                        total,
                        devuelto: dev,
                        neto: total - dev,
                    };
                }),
                totales: { entregado, devuelto, neto: entregado - devuelto },
            };

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerVentasClienteReporte(filtros:any){
        const connection = await db.getConnection();
        
        try {
            //Obtengo la query segun los filtros
            let queryRegistros = await ObtenerQueryVentasCliente(filtros,false,true);

            //Obtengo la lista de registros y el total
            const [rows] = await connection.query(queryRegistros);
            const ventas:VentasClienteCuenta[] = [];
    
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];
                    
                    let venta:VentasClienteCuenta = new VentasClienteCuenta();
                    venta.id = row['id'];
                    venta.nroProceso = row['nroProceso'];
                    venta.proceso = row['proceso'];
                    venta.fecha = row['fecha'];
                    venta.comprobante = row['comprobante'];
                    venta.tipo = row['tipo'];
                    venta.debe = parseFloat(row['debe']);
                    venta.haber = parseFloat(row['haber']);
                    venta.saldo = parseFloat(row['saldo']);
                    venta.estado = row['estado'];     
                    venta.referencia = row['referencia'];
                    venta.sinCargo = parseFloat(row['sinCargo']) || 0;
                   
                    ventas.push(venta);
                }
            }

            return ventas;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerRecibo(idRecibo){
        const connection = await db.getConnection();
        
        try {
            const consulta = `
                SELECT
                    r.id,
                    r.fecha,
                    r.hora,
                    r.fechaBaja,
                    r.observaciones,
                    c.nombre AS cliente,

                    CASE
                        WHEN mp.tipo = 'CREDITO'
                            THEN CONCAT(f.nombre, ' - Crédito')

                        WHEN mp.tipo = 'DEBITO'
                            THEN CONCAT(f.nombre, ' - Débito')

                        WHEN mp.tipo = 'TRANSFERENCIA'
                            THEN CONCAT(f.nombre, ' - Transferencia')

                        ELSE mp.nombre
                    END AS metodoPago,

                    vp.monto AS montoPago,

                    ved.montoAplicado,
                    ved.tipoAplicacion,

                    v.id AS idVenta,
                    v.nroProceso,
                    pv.descripcion AS proceso,

                    r.total,

                    -- A4 (7-nov-2026): recibos no tiene idEmpresa. Se resuelve por la entrega (ventas_entrega.idEmpresa,
                    -- NULL en entregas viejas) y si no por la venta. Si ninguna la tiene, empresa queda en null.
                    c.documento AS clienteDocumento,
                    ci.descripcion AS clienteCondicionIva,
                    emp.id AS empId,
                    emp.razonSocial AS empRazonSocial,
                    emp.cuil AS empCuit,
                    emp.condicion AS empCondicion,
                    emp.direccion AS empDireccion,
                    emp.IIBB AS empIibb,
                    emp.inicioAct AS empInicioAct

                FROM recibos r
                JOIN clientes c ON c.id = r.idCliente
                LEFT JOIN condiciones_iva ci ON ci.id = c.idCondIva

                LEFT JOIN ventas_entrega_detalle ved 
                    ON ved.idRecibo = r.id

                LEFT JOIN ventas_pagos vp 
                    ON vp.idRecibo = r.id

                LEFT JOIN metodos_pago mp 
                    ON mp.id = COALESCE(ved.idMetodoAplicado, vp.idMetodo)

            INNER JOIN fondos f ON f.id = mp.idFondo

                LEFT JOIN ventas v 
                    ON v.id = COALESCE(ved.idVenta, vp.idVenta)

                LEFT JOIN procesos_venta pv 
                    ON pv.id = v.idProceso

                LEFT JOIN ventas_entrega ve
                    ON ve.id = ved.idEntrega

                LEFT JOIN empresas emp
                    ON emp.id = COALESCE(ve.idEmpresa, v.idEmpresa)

                WHERE r.id = ?
            `;
            
            const [rows]: any = await connection.query(consulta, [idRecibo]);
            if (!rows.length) throw new AppError(CodigoError.NOT_FOUND, 'El recibo no existe o no tiene medios de pago asociados.', 404, { modulo: 'CuentasRepo', metodo: 'ObtenerRecibo', idRecibo });

            // Todas las filas de un recibo comparten empresa salvo recibos con ventas de distintas empresas
            // (no debería pasar: una entrega es de una sola empresa). Se toma la primera resuelta.
            const filaEmp = rows.find((x: any) => x.empId != null);
            const recibo = {
                clienteDocumento: rows[0].clienteDocumento ?? null,
                clienteCondicionIva: rows[0].clienteCondicionIva ?? null,
                empresa: filaEmp ? {
                    id: filaEmp.empId,
                    razonSocial: filaEmp.empRazonSocial,
                    cuit: filaEmp.empCuit != null ? String(filaEmp.empCuit) : null,
                    condicion: filaEmp.empCondicion,
                    direccion: filaEmp.empDireccion,
                    iibb: filaEmp.empIibb,
                    inicioAct: filaEmp.empInicioAct
                } : null,
                id: rows[0].id,
                cliente: rows[0].cliente,
                fecha: rows[0].fecha,
                hora: rows[0].hora,
                total: Number(rows[0].total),
                // Para que el front pueda deshabilitar "Dar de baja" si ya está dado de
                // baja, y mostrar el motivo (queda guardado en observaciones al dar de baja).
                fechaBaja: rows[0].fechaBaja ?? null,
                observaciones: rows[0].observaciones ?? null,

                pagos: Object.values(
                    rows.reduce((acc, r) => {
                        if (!r.metodoPago) return acc;

                        if (!acc[r.metodoPago]) {
                            acc[r.metodoPago] = {
                                metodo: r.metodoPago,
                                monto: 0
                            };
                        }

                        acc[r.metodoPago].monto += Number(
                            r.montoPago ?? r.montoAplicado ?? 0
                        );
                        return acc;
                    }, {})
                ),

                detalles: Object.values(
                    rows.reduce((acc, r, index) => {

                        const key = `${r.tipoAplicacion}_${r.idVenta || index}`;

                        if (!r.tipoAplicacion) return acc;

                        if (!acc[key]) {
                            acc[key] = {
                                tipoAplicacion: r.tipoAplicacion,
                                montoAplicado: Number(r.montoAplicado),

                                idVenta: r.idVenta || null,
                                nroProceso: r.nroProceso || null,
                                proceso: r.proceso || null
                            };
                        }

                        return acc;

                    }, {})
                ),
                ventas: Object.values(
                    rows.reduce((acc, r) => {
                        if (!r.idVenta) return acc;

                        if (!acc[r.idVenta]) {
                            acc[r.idVenta] = {
                                id: r.idVenta,
                                nroProceso: r.nroProceso,
                                proceso: r.proceso
                            };
                        }

                        return acc;
                    }, {})
                )
            };

            return recibo;

        } catch (error: any) {
            throw error;
        } finally {
            connection.release();
        }
    }

    async ObtenerSaldoCliente(idCliente){
        const connection = await db.getConnection();
        
        try {
            const [rows]: any = await connection.query(
                `
                SELECT 
                (
                    COALESCE(c.inicial, 0)

                    + COALESCE((
                        SELECT 
                            SUM(
                                CASE 
                                    WHEN v.idTComprobante NOT IN (3, 8, 13, 100)
                                    THEN v.total
                                    ELSE -v.total
                                END
                            )
                        FROM ventas v
                        WHERE v.fechaBaja IS NULL
                        AND v.idProceso IN (${SQL_PROCESOS_CON_SALDO})
                        AND v.idCliente = c.id
                    ), 0)

                    - COALESCE((
                        SELECT SUM(vp.monto)
                        FROM ventas_pagos vp
                        JOIN recibos r ON r.id = vp.idRecibo
                        JOIN metodos_pago mp ON mp.id = vp.idMetodo
                        -- Por tipo, no por id fijo (13 solo es "Saldo a favor" en la
                        -- empresa 1) - mismo criterio que ObtenerQuery().
                        WHERE r.fechaBaja IS NULL
                        AND r.idCliente = c.id
                        AND mp.tipo <> 'SALDO_FAVOR'
                        -- Excluye la fila-ancla de cancelación de Saldo Inicial (cuando
                        -- el método necesita ancla: CHEQUE/CREDITO/retención). Esa plata
                        -- ya está reflejada en clientes.inicial (mutado a 0/menos), así
                        -- que sumarla acá de nuevo la restaba dos veces - mismo bug que
                        -- en la CTE entregas de ObtenerQuery(), corregido 07/2026.
                        AND NOT EXISTS (
                            SELECT 1 FROM ventas_entrega_detalle ved
                            WHERE ved.idRecibo = vp.idRecibo
                            AND ved.idVenta IS NULL
                            AND ved.montoAplicado = vp.monto
                            AND ved.tipoAplicacion = 'SALDO_INICIAL'
                        )
                    ), 0)

                ) AS saldoFinal

                FROM clientes c
                WHERE c.id = ?
                AND c.fechaBaja IS NULL;
                `,
                [idCliente]
            );

            return parseFloat(rows[0].saldoFinal);

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    //#endregion

    async EntregaDinero(data: EntregaDineroDTO, usuario: string): Promise<string> {
        const connection = await db.getConnection();

        //Obtengo el inicial del cliente para cancelarlo primero
        const [[cliente]]: any = await connection.query(
            `
            SELECT inicial
            FROM clientes
            WHERE id = ?
            `,
            [data.idCliente]
        );

        try {
            await connection.beginTransaction();

            // Obtener ventas a cancelar
            let ventasImpagas = await ObtenerVentasImpagas(connection, data.idCliente);
            const usuarioActivo = usuario;

            // Se resuelve una sola vez: toda la entrega usa el mismo método de pago.
            // Si es Cheque/Crédito, la plata no es real todavía y va a "Valores a
            // Acreditar" (igual que en una venta normal, ver RegistrarMovimientosVenta
            // en ventasRepository.ts) en vez de entrar directo al fondo del método.
            // Se registra UN solo valores_acreditar por el monto total de la entrega
            // (no uno por cada venta que cancela) porque operativamente es un único
            // cheque/cupón físico, aunque internamente se reparta entre varias ventas.
            const { idFondo: idFondoDestino, tipo } = await GetMetodoPago(connection, data.idMetodo);
            AsegurarMetodoCobroCliente(tipo, data.idMetodo);
            const esValorAcreditar = ['CHEQUE', 'CREDITO'].includes(tipo);
            const idFondoValores = esValorAcreditar ? await GetIdFondoValoresAcreditar(connection) : null;

            // Retención sufrida (Ganancias/IIBB/SUSS): cancela deuda del cliente igual
            // que el resto de la entrega, pero no es plata real - se descuenta
            // proporcionalmente de cada fragmento que se aplica (saldo inicial, cada
            // venta, remanente a saldo a favor) y va a un fondo virtual aparte en vez
            // de a "Valores a Acreditar" o al fondo del método. Independiente de
            // esValorAcreditar a propósito: hoy solo llega desde el front para CHEQUE,
            // pero el backend no lo asume (ver RetencionDTO).
            const montoRetencion = data.retencion?.importe || 0;
            const montoTotalAplicar = data.monto + montoRetencion;
            const ratioCheque = montoTotalAplicar > 0 ? data.monto / montoTotalAplicar : 1;
            const idFondoRetenciones = montoRetencion > 0 ? await GetIdFondoRetenciones(connection) : null;
            // Ancla para valores_acreditar.idVentaPago / retenciones.idVentaPago (ambas
            // NOT NULL): se toma el primer ventas_pagos que se genere en esta entrega,
            // sea por saldo inicial, por una venta impaga, o por saldo a favor.
            const necesitaAncla = esValorAcreditar || montoRetencion > 0;
            let idVentaPagoAncla: number | null = null;

            // Registro de la Cabecera de entrega (monto total incluyendo retención: es
            // lo que efectivamente cancela/acredita la cuenta del cliente)
            const [res] = await connection.query<ResultSetHeader>(
                `
                INSERT INTO ventas_entrega (idCliente, idEmpresa, monto, fecha)
                VALUES (?, ?, ?, NOW())
                `,
                [data.idCliente, data.idEmpresa ?? null, montoTotalAplicar]
            );
            const idEntrega = res.insertId;
            //=====================================

            // Registro del recibo (mismo criterio: total incluye retención, para que
            // coincida con la suma de ventas_pagos y no descuadre el extracto de cuenta)
            const [resRecibo] = await connection.query<ResultSetHeader>(
                `
                INSERT INTO recibos
                (idCliente, fecha, hora, total, observaciones)
                VALUES (?, CURRENT_DATE, CURRENT_TIME, ?, ?)
                `,
                [data.idCliente, montoTotalAplicar, data.observaciones]
            );
            const idRecibo = resRecibo.insertId;
            //=====================================

            //Definicion del monto
            let montoRestante = montoTotalAplicar;

            //Cancelación de deuda inicial
            if (cliente.inicial > 0 && montoRestante > 0) {

                const aplicadoInicial = Math.min(
                    cliente.inicial,
                    montoRestante
                );

                await connection.query(
                    `
                    UPDATE clientes
                    SET inicial = inicial - ?
                    WHERE id = ?
                    `,
                    [aplicadoInicial, data.idCliente]
                );

                //Agregamos un registro de detalle
                await connection.query(
                    `
                    INSERT INTO ventas_entrega_detalle
                    (
                        idEntrega,
                        idRecibo,
                        idVenta,
                        idMetodoAplicado,
                        montoAplicado,
                        tipoAplicacion
                    )
                    VALUES (?, ?, NULL, ?, ?, 'SALDO_INICIAL')
                    `,
                    [
                        idEntrega,
                        idRecibo,
                        data.idMetodo,
                        aplicadoInicial
                    ]
                );

                // La cancelación de saldo inicial no genera su propio ventas_pagos
                // (comportamiento previo sin cambios). Si esta entrega necesita ancla
                // (Cheque/Crédito o retención) y todavía no hay una, se crea acá un
                // ventas_pagos con idVenta NULL (mismo patrón que ya se usa para el
                // remanente de saldo a favor, más abajo).
                if (necesitaAncla && idVentaPagoAncla === null) {
                    const [pagoAncla] = await connection.query<ResultSetHeader>(
                        `
                        INSERT INTO ventas_pagos (idVenta, idMetodo, monto, idEntrega, idRecibo)
                        VALUES (NULL, ?, ?, ?, ?)
                        `,
                        [data.idMetodo, aplicadoInicial, idEntrega, idRecibo]
                    );
                    idVentaPagoAncla = pagoAncla.insertId;
                }

                // Sale de cuenta corriente
                await InsertMovimientoFondo(connection, {
                    idCaja: data.idCaja,
                    idFondo: 4,
                    tipo: 'EGRESO',
                    origen: 'COBRO_CC',
                    idReferencia: null,
                    monto: aplicadoInicial,
                    descripcion: `Cancelación saldo inicial cliente ${data.idCliente}`,
                    usuario: usuarioActivo,
                    idEmpresa: data.idEmpresa
                });

                // Entra al fondo real / Valores a Acreditar (porción cheque) y al fondo
                // de Retenciones (porción retención), proporcional a este fragmento.
                const { cheque: chequeInicial, retencion: retencionInicial } = SplitFragmento(aplicadoInicial, ratioCheque);

                if (chequeInicial > 0) {
                    await InsertMovimientoFondo(connection, {
                        idCaja: data.idCaja,
                        idFondo: esValorAcreditar ? idFondoValores! : idFondoDestino,
                        tipo: 'INGRESO',
                        origen: 'COBRO_CC',
                        idReferencia: null,
                        monto: chequeInicial,
                        descripcion: esValorAcreditar
                            ? `Cobro saldo inicial cliente ${data.idCliente} - ${tipo} pendiente`
                            : `Cobro saldo inicial cliente ${data.idCliente}`,
                        usuario: usuarioActivo,
                        idEmpresa: data.idEmpresa
                    });
                }

                if (retencionInicial > 0) {
                    await InsertMovimientoFondo(connection, {
                        idCaja: data.idCaja,
                        idFondo: idFondoRetenciones!,
                        tipo: 'INGRESO',
                        origen: 'COBRO_CC',
                        idReferencia: null,
                        monto: retencionInicial,
                        descripcion: `Retención ${data.retencion!.tipo} sufrida - saldo inicial cliente ${data.idCliente}`,
                        usuario: usuarioActivo,
                        idEmpresa: data.idEmpresa
                    });
                }

                montoRestante -= aplicadoInicial;
            }

            // Recorrer ventas impagas para cancelarlas
            for (const venta of ventasImpagas) {
                if (montoRestante <= 0) break;

                const deuda = venta.total - venta.pagado;
                if (deuda <= 0) continue;

                const montoAplicado = Math.min(deuda, montoRestante);

                // Registro del Pago
                const [pagoResult] = await connection.query<ResultSetHeader>(
                    `
                    INSERT INTO ventas_pagos (idVenta, idMetodo, monto, idEntrega, idRecibo)
                    VALUES (?, ?, ?, ?, ?)
                    `,
                    [venta.id, data.idMetodo, montoAplicado, idEntrega, idRecibo]
                );
                if (idVentaPagoAncla === null) idVentaPagoAncla = pagoResult.insertId;

                // Retirar de ventas_pagos la porción de Cuenta Corriente que se acaba de
                // cobrar: sin esto, la venta queda con la fila CC original (deuda total)
                // MÁS la fila del pago real recién insertada, sumando más que venta.total
                // (ventas_pagos deja de reflejar cómo está compuesta la venta hoy). La
                // traza de que esta plata se cobró por esta entrega ya queda en
                // ventas_entrega_detalle (abajo) - no se pierde historial, solo se
                // mantiene ventas_pagos consistente con el total real.
                // Bug real: Ventas #101, #103, #126 (corregido jul-2026).
                let restanteAReducir = montoAplicado;
                const [filasCC]: any = await connection.query(
                    `
                    SELECT vp.id, vp.monto
                    FROM ventas_pagos vp
                    JOIN metodos_pago mp ON mp.id = vp.idMetodo
                    WHERE vp.idVenta = ? AND mp.tipo = 'CUENTA_CORRIENTE'
                    ORDER BY vp.id ASC
                    `,
                    [venta.id]
                );
                for (const filaCC of filasCC) {
                    if (restanteAReducir <= 0) break;
                    const aReducir = Math.min(Number(filaCC.monto), restanteAReducir);
                    const nuevoMonto = Number(filaCC.monto) - aReducir;
                    if (nuevoMonto <= 0) {
                        await connection.query(`DELETE FROM ventas_pagos WHERE id = ?`, [filaCC.id]);
                    } else {
                        await connection.query(`UPDATE ventas_pagos SET monto = ? WHERE id = ?`, [nuevoMonto, filaCC.id]);
                    }
                    restanteAReducir -= aReducir;
                }

                // Detalle entrega
                await connection.query(
                    `
                    INSERT INTO ventas_entrega_detalle
                    (idEntrega, idRecibo, idVenta, idMetodoAplicado, montoAplicado)
                    VALUES (?, ?, ?, ?, ?)
                    `,
                    [idEntrega, idRecibo, venta.id, data.idMetodo, montoAplicado]
                );

                // ¿Quedó saldada?
                if (montoAplicado === deuda) {
                    await connection.query(
                    `UPDATE ventas SET impaga = 0 WHERE id = ?`,
                    [venta.id]
                    );
                }

                // Sale de cuenta corriente
                await InsertMovimientoFondo(connection, {
                    idCaja: data.idCaja,
                    idFondo: 4,
                    tipo: 'EGRESO',
                    origen: 'COBRO_CC',
                    idReferencia: venta.id,
                    monto: montoAplicado,
                    descripcion: `Cancelación deuda venta #${venta.id}`,
                    usuario: usuarioActivo,
                    idEmpresa: data.idEmpresa
                });

                // Entra al fondo real / Valores a Acreditar (porción cheque) y al fondo
                // de Retenciones (porción retención), proporcional a este fragmento.
                const { cheque: chequeVenta, retencion: retencionVenta } = SplitFragmento(montoAplicado, ratioCheque);

                if (chequeVenta > 0) {
                    await InsertMovimientoFondo(connection, {
                        idCaja: data.idCaja,
                        idFondo: esValorAcreditar ? idFondoValores! : idFondoDestino,
                        tipo: 'INGRESO',
                        origen: 'COBRO_CC',
                        idReferencia: venta.id,
                        monto: chequeVenta,
                        descripcion: esValorAcreditar
                            ? `Cobro deuda venta #${venta.id} - ${tipo} pendiente`
                            : `Cobro deuda venta #${venta.id}`,
                        usuario: usuarioActivo,
                        idEmpresa: data.idEmpresa
                    });
                }

                if (retencionVenta > 0) {
                    await InsertMovimientoFondo(connection, {
                        idCaja: data.idCaja,
                        idFondo: idFondoRetenciones!,
                        tipo: 'INGRESO',
                        origen: 'COBRO_CC',
                        idReferencia: venta.id,
                        monto: retencionVenta,
                        descripcion: `Retención ${data.retencion!.tipo} sufrida - venta #${venta.id}`,
                        usuario: usuarioActivo,
                        idEmpresa: data.idEmpresa
                    });
                }

                montoRestante -= montoAplicado;
            }

            //Queda saldo pendiente?
            //Se guarda en saldo a favor del cliente
            if (montoRestante > 0) {
                const [pagoResult] = await connection.query<ResultSetHeader>(
                    `
                    INSERT INTO ventas_pagos (idVenta, idMetodo, monto, idEntrega, idRecibo)
                    VALUES (NULL, ?, ?, ?, ?)
                    `,
                    [data.idMetodo, montoRestante, idEntrega, idRecibo]
                );
                if (idVentaPagoAncla === null) idVentaPagoAncla = pagoResult.insertId;

                //Insertamos un registro de detalle
                await connection.query(
                    `
                    INSERT INTO ventas_entrega_detalle
                    (
                        idEntrega,
                        idRecibo,
                        idVenta,
                        idMetodoAplicado,
                        montoAplicado,
                        tipoAplicacion
                    )
                    VALUES (?, ?, NULL, ?, ?, 'SALDO_A_FAVOR')
                    `,
                    [
                        idEntrega,
                        idRecibo,
                        data.idMetodo,
                        montoRestante
                    ]
                );

                // Ingresa plata real / "Valores a Acreditar" (porción cheque) y fondo de
                // Retenciones (porción retención), proporcional a este remanente.
                const { cheque: chequeExcedente, retencion: retencionExcedente } = SplitFragmento(montoRestante, ratioCheque);

                if (chequeExcedente > 0) {
                    await InsertMovimientoFondo(connection, {
                        idCaja: data.idCaja,
                        idFondo: esValorAcreditar ? idFondoValores! : idFondoDestino,
                        tipo: 'INGRESO',
                        origen: 'INGRESO_MANUAL',
                        idReferencia: idEntrega,
                        monto: chequeExcedente,
                        descripcion: esValorAcreditar
                            ? `Entrega excedente cliente ${data.idCliente} - ${tipo} pendiente`
                            : `Entrega excedente cliente ${data.idCliente}`,
                        usuario: usuarioActivo,
                        idEmpresa: data.idEmpresa
                    });
                }

                if (retencionExcedente > 0) {
                    await InsertMovimientoFondo(connection, {
                        idCaja: data.idCaja,
                        idFondo: idFondoRetenciones!,
                        tipo: 'INGRESO',
                        origen: 'INGRESO_MANUAL',
                        idReferencia: idEntrega,
                        monto: retencionExcedente,
                        descripcion: `Retención ${data.retencion!.tipo} sufrida - excedente cliente ${data.idCliente}`,
                        usuario: usuarioActivo,
                        idEmpresa: data.idEmpresa
                    });
                }

                // Genera saldo a favor (reconocimiento contable de la deuda del cliente
                // hacia nosotros; no representa movimiento de fondo real, así que no se
                // ve afectado por si el método es Cheque/Crédito)
                await InsertMovimientoFondo(connection, {
                    idCaja: data.idCaja,
                    idFondo: 5,
                    tipo: 'INGRESO',
                    origen: 'AJUSTE',
                    idReferencia: idEntrega,
                    tipoReferencia: 'VENTA_ENTREGA',
                    monto: montoRestante,
                    descripcion: `Saldo a favor cliente ${data.idCliente}`,
                    usuario: usuarioActivo,
                    idEmpresa: data.idEmpresa
                });
            }

            // Cheque/Crédito: se registra UNA vez, por el monto total de la entrega,
            // el "valor a acreditar" pendiente de decidir a qué fondo real impacta.
            if (esValorAcreditar) {
                const idValor = await InsertValorAcreditar(connection, {
                    idEmpresa: data.idEmpresa,
                    idVentaPago: idVentaPagoAncla,
                    tipo: tipo === 'CREDITO' ? 'TARJETA_CREDITO' : 'CHEQUE',
                    monto: data.monto,
                    // CRÉDITO: el fondo destino es el banco real del método
                    // CHEQUE: null, se elige al momento de acreditar
                    idFondoDestino: tipo === 'CREDITO' ? idFondoDestino : null,
                    usuarioAlta: usuarioActivo
                });

                if (tipo === 'CHEQUE' && data.cheque) {
                    await InsertCheque(connection, idValor, data.cheque);
                }
            }

            // Retención: un solo registro por el monto total retenido de la entrega,
            // mismo criterio que valores_acreditar para el cheque (aunque el monto se
            // haya repartido en fragmentos entre varias ventas más arriba).
            if (montoRetencion > 0 && data.retencion) {
                await InsertRetencion(connection, idVentaPagoAncla!, data.retencion, usuarioActivo);
            }

            await connection.commit();
            return "OK";

        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }


    async RevertirEntrega(idEntrega: number): Promise<string> {
        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();

            // 1️⃣ Obtener detalle
            const [detalles] = await connection.query<any[]>(
                `
                SELECT idVenta, idMetodoAplicado, montoAplicado
                FROM ventas_entrega_detalle
                WHERE idEntrega = ?
                `,
                [idEntrega]
            );

            if (!detalles.length) {
                throw new Error("No se encontró la entrega");
            }

            // 2️⃣ Revertir pagos
            for (const d of detalles) {
                await connection.query(
                    `
                    DELETE FROM ventas_pagos
                    WHERE idVenta = ?
                    AND idEntrega = ?`,
                    [d.idVenta, idEntrega]
                );

                // 3️⃣ Recalcular estado de la venta (excluye CUENTA_CORRIENTE del
                // "pagado real" - mismo criterio que ObtenerVentasImpagas más abajo,
                // si no una venta financiada a CC recalculaba impaga=0 al revertir
                // cualquier otro pago suyo, aunque la deuda CC siga en pie).
                const [[venta]] = await connection.query<any[]>(
                    `
                    SELECT
                        v.total,
                        IFNULL(SUM(p.monto), 0) AS pagado
                    FROM ventas v
                    LEFT JOIN ventas_pagos p
                        ON p.idVenta = v.id
                        AND p.idMetodo NOT IN (SELECT id FROM metodos_pago WHERE tipo = 'CUENTA_CORRIENTE')
                    WHERE v.id = ?
                    GROUP BY v.id
                    `,
                    [d.idVenta]
                );

                const impaga = venta.pagado < venta.total ? 1 : 0;

                await connection.query(
                    `UPDATE ventas SET impaga = ? WHERE id = ?`,
                    [impaga, d.idVenta]
                );
            }

            // 4️⃣ Eliminar historial
            await connection.query(
                `DELETE FROM ventas_entrega_detalle WHERE idEntrega = ?`,
                [idEntrega]
            );

            await connection.query(
                `DELETE FROM ventas_entrega WHERE id = ?`,
                [idEntrega]
            );

            await connection.commit();
            return "OK";

        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }


    // Da de baja un recibo completo (cobro directo, Entrega de Dinero, o mirror de
    // Nota de Crédito histórico), revirtiendo todo lo que ese recibo generó: fondos
    // reales, Valores a Acreditar, Retenciones Sufridas, saldo inicial, saldo a favor
    // y el estado (impaga/Cuenta Corriente) de las ventas afectadas.
    //
    // Bloqueos duros (se evalúan ANTES de escribir nada - si alguno dispara, la
    // operación aborta completa, no hay baja parcial):
    //   1) Cualquier Cheque/Crédito de este recibo ya ACREDITADO a un fondo real.
    //   2) Si el recibo es una Entrega de Dinero que generó saldo a favor, ese saldo
    //      ya fue (parcial o totalmente) consumido por otra operación del cliente.
    //
    // Cheque/Crédito y Retención: se borran físicamente (cheques -> valores_acreditar,
    // y retenciones) en vez de marcarlos RECHAZADO/baja lógica, porque
    // valores_acreditar.idVentaPago y retenciones.idVentaPago tienen FK contra
    // ventas_pagos sin ON DELETE CASCADE - no se puede borrar la fila de ventas_pagos
    // mientras existan (y si no se borra esa fila, ObtenerVentasImpagas la sigue
    // contando como pagado real en la próxima Entrega de Dinero). El rastro de que
    // existieron queda en movimientos_fondos (append-only) vía el contra-asiento.
    //
    // Ver HANDOFF-dar-de-baja-recibo.md para el diseño completo y el razonamiento
    // detrás de cada decisión.
    async DarBajaRecibo(data: DarBajaReciboDTO, usuario: string): Promise<any> {
        const { idRecibo, idCaja } = data;
        const motivo = (data.motivo || '').trim();
        if (!motivo) {
            throw { status: 400, message: 'El motivo es obligatorio para dar de baja un recibo.' };
        }

        const usuarioActivo = usuario;
        const connection = await db.getConnection();
        let enTransaccion = false;

        try {
            // ---------------------------------------------------------------
            // FASE 1: identificar origen + bloqueos duros (sin escribir nada)
            // ---------------------------------------------------------------
            const [[recibo]]: any = await connection.query(
                `SELECT id, idCliente, fechaBaja FROM recibos WHERE id = ?`,
                [idRecibo]
            );
            if (!recibo) throw { status: 404, message: 'Recibo no encontrado.' };
            if (recibo.fechaBaja) throw { status: 400, message: 'El recibo ya fue dado de baja.' };

            const pagos = await ObtenerPagosRecibo(connection, idRecibo);

            // idEntrega se identifica vía ventas_entrega_detalle.idRecibo, NO vía
            // pagos.idEntrega: una Entrega de Dinero que solo cancela saldo inicial (sin
            // ventas, sin remanente) con un método Efectivo/Débito/Transferencia no
            // genera NINGUNA fila en ventas_pagos (el "ancla" solo se crea si hace falta
            // para Cheque/Crédito/Retención, ver EntregaDinero) - inferir el origen desde
            // `pagos` fallaba en ese caso puntual.
            const [[entregaRow]]: any = await connection.query(
                `SELECT idEntrega, idMetodoAplicado FROM ventas_entrega_detalle WHERE idRecibo = ? LIMIT 1`,
                [idRecibo]
            );
            const idEntrega = entregaRow?.idEntrega ?? null;

            if (!pagos.length && idEntrega == null) {
                throw { status: 400, message: 'El recibo no tiene pagos ni aplicaciones asociadas; no corresponde darlo de baja con esta función.' };
            }

            const idsPagos = pagos.map((p: any) => p.id);
            const inPagos = idsPagos.map(() => '?').join(',');

            // Bloqueo duro 1: Cheque/Crédito ya ACREDITADO -> bloquea TODO el recibo
            // (si idsPagos está vacío - caso del párrafo de arriba - no hay Cheque/Crédito
            // posible: esos métodos siempre generan su fila ancla en ventas_pagos).
            const [valoresRecibo]: any = idsPagos.length
                ? await connection.query(
                    `SELECT id, estado, monto, tipo, idEmpresa FROM valores_acreditar WHERE idVentaPago IN (${inPagos})`,
                    idsPagos
                  )
                : [[]];
            const valorAcreditado = valoresRecibo.find((v: any) => v.estado === 'ACREDITADO');
            if (valorAcreditado) {
                throw {
                    status: 400,
                    message: `No se puede dar de baja: el valor #${valorAcreditado.id} (${valorAcreditado.tipo}) ya fue acreditado a un fondo real.`
                };
            }

            // Bloqueo duro 1b: Cheque ya ENDOSADO a un proveedor. Borrar el valor dejaría ese pago de compra
            // apuntando a un cheque inexistente y sacaría de Fondos plata que ya salió por el endoso.
            const valorEndosado = valoresRecibo.find((v: any) => v.estado === 'ENDOSADO');
            if (valorEndosado) {
                throw {
                    status: 400,
                    message: `No se puede dar de baja: el cheque (valor #${valorEndosado.id}) ya fue endosado a un proveedor. Anulá primero ese pago.`
                };
            }

            // Bloqueo duro 2: saldo a favor generado por esta Entrega ya consumido
            // (parcial o totalmente). Criterio acordado: pool neteado por cliente (el
            // esquema no trackea "consumo" por lote) - se permite la baja si el crédito
            // disponible actual del cliente (generado - consumido) cubre al menos el
            // monto que generó ESTA entrega.
            if (idEntrega != null) {
                const [[favorGenerado]]: any = await connection.query(
                    `
                    SELECT COALESCE(SUM(montoAplicado), 0) AS monto
                    FROM ventas_entrega_detalle
                    WHERE idEntrega = ? AND tipoAplicacion = 'SALDO_A_FAVOR'
                    `,
                    [idEntrega]
                );

                if (Number(favorGenerado.monto) > 0) {
                    const disponible = await CreditoDisponibleCliente(connection, recibo.idCliente);
                    if (disponible < Number(favorGenerado.monto)) {
                        throw {
                            status: 400,
                            message: 'No se puede dar de baja: el saldo a favor generado por esta entrega ya fue consumido (parcial o totalmente) en otra operación.'
                        };
                    }
                }
            }

            // ---------------------------------------------------------------
            // FASE 2: reversión real, dentro de transacción
            // ---------------------------------------------------------------
            await connection.beginTransaction();
            enTransaccion = true;

            // Re-chequeo de idempotencia + lock, ahora sí dentro de la transacción
            // (protege contra una carrera entre la Fase 1 y acá).
            const [[reciboLock]]: any = await connection.query(
                `SELECT fechaBaja FROM recibos WHERE id = ? FOR UPDATE`,
                [idRecibo]
            );
            if (reciboLock.fechaBaja) throw { status: 400, message: 'El recibo ya fue dado de baja.' };

            if (valoresRecibo.length) {
                const idsValores = valoresRecibo.map((v: any) => v.id);
                const inValores = idsValores.map(() => '?').join(',');
                await connection.query(`SELECT id FROM valores_acreditar WHERE id IN (${inValores}) FOR UPDATE`, idsValores);
            }

            const IDS_TCOMPROBANTE_NC = [3, 8, 13, 100]; // mismo set que ObtenerQuery/ObtenerVentasClienteReporte

            // --- Reversión de Cheque/Crédito: borrado físico (cheques -> valores_acreditar) ---
            let idFondoValores: number | null = null;
            for (const valor of valoresRecibo) {
                if (valor.tipo === 'CHEQUE') {
                    await connection.query(`DELETE FROM cheques WHERE idValor = ?`, [valor.id]);
                }
                if (idFondoValores === null) idFondoValores = await GetIdFondoValoresAcreditar(connection);
                await InsertMovimientoFondo(connection, {
                    idCaja, idFondo: idFondoValores, tipo: 'EGRESO', origen: 'ACREDITACION_VALOR',
                    idReferencia: null, monto: valor.monto,
                    descripcion: `Baja recibo #${idRecibo} - reversión valor #${valor.id} (${valor.tipo})`,
                    usuario: usuarioActivo, idEmpresa: valor.idEmpresa
                } as any);
                await connection.query(`DELETE FROM valores_acreditar WHERE id = ?`, [valor.id]);
            }

            // --- Reversión de Retención asociada (si la hubo) ---
            const [retencionesRecibo]: any = idsPagos.length
                ? await connection.query(
                    `SELECT id, tipo, importe, idVentaPago FROM retenciones WHERE idVentaPago IN (${inPagos})`,
                    idsPagos
                  )
                : [[]];
            // Mapa idVentaPago -> idEmpresa (de `pagos`, que ya trae v.idEmpresa vía
            // ObtenerPagosRecibo) para poder taggear la reversión de retención con la
            // misma empresa del pago que la generó.
            const empresaPorVentaPago = new Map<number, number | null>(
                pagos.map((p: any) => [p.id, p.idEmpresa ?? null])
            );
            let idFondoRetenciones: number | null = null;
            for (const ret of retencionesRecibo) {
                if (idFondoRetenciones === null) idFondoRetenciones = await GetIdFondoRetenciones(connection);
                await InsertMovimientoFondo(connection, {
                    idCaja, idFondo: idFondoRetenciones, tipo: 'EGRESO', origen: 'AJUSTE',
                    idReferencia: null, monto: ret.importe,
                    descripcion: `Baja recibo #${idRecibo} - reversión retención ${ret.tipo}`,
                    usuario: usuarioActivo, idEmpresa: empresaPorVentaPago.get(ret.idVentaPago) ?? null
                } as any);
                await connection.query(`DELETE FROM retenciones WHERE id = ?`, [ret.id]);
            }

            // Empresa de la entrega, para taggear las reversiones que no están atadas a
            // una venta puntual (saldo inicial, saldo a favor, fondo real): se toma del
            // primer pago con idEmpresa disponible (todos los pagos de una misma entrega
            // comparten empresa). Si la entrega no generó ningún ventas_pagos (caso
            // borde: cancelación 100% de saldo inicial, sin ancla ni ventas), queda en
            // null - no hay de dónde derivarlo de forma confiable, mismo gap que existía
            // en el insert original (ver EntregaDinero).
            // Empresa real que cobró esta entrega: se lee directo de ventas_entrega
            // (persistida desde sep-2026, ver 20260908120000_add_idempresa_ventas_entrega.js)
            // en vez de inferirla de las ventas canceladas - esas son la empresa que
            // FACTURÓ la venta, no necesariamente la que cobró el dinero (selector de
            // empresa del formulario de Entrega de Dinero). Fallback a la inferencia
            // anterior solo para recibos anteriores a la migración (columna en NULL).
            const [[entregaEmpresaRow]]: any = idEntrega != null
                ? await connection.query(`SELECT idEmpresa FROM ventas_entrega WHERE id = ?`, [idEntrega])
                : [[null]];
            const idEmpresaEntrega: number | null =
                entregaEmpresaRow?.idEmpresa
                ?? pagos.find((p: any) => p.idEmpresa != null)?.idEmpresa
                ?? null;

            if (idEntrega != null) {
                // ---- Entrega de Dinero: reversión completa ----

                // Restaurar clientes.inicial
                const [[cancelacionInicial]]: any = await connection.query(
                    `SELECT COALESCE(SUM(montoAplicado),0) AS monto FROM ventas_entrega_detalle WHERE idEntrega = ? AND tipoAplicacion = 'SALDO_INICIAL'`,
                    [idEntrega]
                );
                if (Number(cancelacionInicial.monto) > 0) {
                    await connection.query(`UPDATE clientes SET inicial = inicial + ? WHERE id = ?`, [cancelacionInicial.monto, recibo.idCliente]);
                    await InsertMovimientoFondo(connection, {
                        idCaja, idFondo: 4, tipo: 'INGRESO', origen: 'AJUSTE',
                        idReferencia: null, monto: cancelacionInicial.monto,
                        descripcion: `Baja recibo #${idRecibo} - reversión cancelación saldo inicial cliente ${recibo.idCliente}`,
                        usuario: usuarioActivo, idEmpresa: idEmpresaEntrega
                    } as any);
                }

                // Reponer al pool virtual de Cuenta Corriente (fondo 4) por cada venta
                // cancelada por esta entrega (esto es independiente del contra-asiento en
                // el fondo real/Valores a Acreditar, hecho más abajo - son dos libros
                // distintos, ver HANDOFF).
                for (const p of pagos) {
                    if (p.idVenta == null) continue;
                    await InsertMovimientoFondo(connection, {
                        idCaja, idFondo: 4, tipo: 'INGRESO', origen: 'AJUSTE',
                        idReferencia: p.idVenta, tipoReferencia: 'VENTA', monto: p.monto,
                        descripcion: `Baja recibo #${idRecibo} - reversión cancelación deuda venta #${p.idVenta}`,
                        usuario: usuarioActivo, idEmpresa: p.idEmpresa
                    } as any);
                }

                // Anular saldo a favor generado (si lo hubo)
                const [[favorGenerado]]: any = await connection.query(
                    `SELECT COALESCE(SUM(montoAplicado),0) AS monto FROM ventas_entrega_detalle WHERE idEntrega = ? AND tipoAplicacion = 'SALDO_A_FAVOR'`,
                    [idEntrega]
                );
                if (Number(favorGenerado.monto) > 0) {
                    await InsertMovimientoFondo(connection, {
                        idCaja, idFondo: 5, tipo: 'EGRESO', origen: 'AJUSTE',
                        idReferencia: idEntrega, tipoReferencia: 'VENTA_ENTREGA', monto: favorGenerado.monto,
                        descripcion: `Baja recibo #${idRecibo} - reversión saldo a favor generado cliente ${recibo.idCliente}`,
                        usuario: usuarioActivo, idEmpresa: idEmpresaEntrega
                    } as any);
                }

                // Reversión del fondo real (Efectivo/Débito/Transferencia) para la porción
                // de la entrega que NO fue Cheque/Crédito (esa ya se revirtió arriba vía
                // valores_acreditar, con el monto total de la operación). Se descuenta la
                // porción de retención (si la hubo) porque esa ya se revirtió aparte contra
                // el fondo "Retenciones Sufridas".
                const esValorAcreditar = pagos.some((p: any) => ['CHEQUE', 'CREDITO'].includes(p.tipoMetodo));
                if (!esValorAcreditar) {
                    // Monto real total de la entrega tomado de ventas_entrega_detalle (no de
                    // `pagos`): el fragmento de saldo inicial no genera fila en ventas_pagos
                    // si la entrega no necesitaba ancla (ver detección de idEntrega más
                    // arriba) - sumar solo `pagos` subestima el monto a revertir en ese caso.
                    const [[totalEntregaRow]]: any = await connection.query(
                        `SELECT COALESCE(SUM(montoAplicado),0) AS monto FROM ventas_entrega_detalle WHERE idEntrega = ?`,
                        [idEntrega]
                    );
                    const totalRetencion = retencionesRecibo.reduce((acc: number, r: any) => acc + Number(r.importe), 0);
                    const montoFondoReal = Number(totalEntregaRow.monto) - totalRetencion;
                    if (montoFondoReal > 0) {
                        // Bloqueo duro 3: sin empresa determinada no se puede tagear el
                        // contra-asiento del fondo real - rompería el saldo por empresa
                        // en silencio, como pasó con las entregas de excedente cliente
                        // 12060 pre-migración (ver Correccion idEmpresa NULL baja recibos
                        // 213 y 399 - sep-2026.sql). Se frena la baja y se loguea para
                        // resolución manual en vez de dejar el dato corrupto.
                        if (idEmpresaEntrega == null) {
                            throw {
                                status: 400,
                                message: `No se puede dar de baja el recibo #${idRecibo}: no se pudo determinar la empresa de la entrega #${idEntrega} para revertir $${montoFondoReal} del fondo real (idMetodoAplicado ${entregaRow.idMetodoAplicado}). Requiere corrección manual.`
                            };
                        }
                        // idMetodo también se toma de ventas_entrega_detalle (idMetodoAplicado),
                        // no de pagos[0], por la misma razón: `pagos` puede venir vacío.
                        const { idFondo } = await GetMetodoPago(connection, entregaRow.idMetodoAplicado);
                        await InsertMovimientoFondo(connection, {
                            idCaja, idFondo, tipo: 'EGRESO', origen: 'AJUSTE',
                            idReferencia: idEntrega, tipoReferencia: 'VENTA_ENTREGA', monto: montoFondoReal,
                            descripcion: `Baja recibo #${idRecibo} - reversión entrega cliente ${recibo.idCliente}`,
                            usuario: usuarioActivo, idEmpresa: idEmpresaEntrega
                        } as any);
                    }
                }

                await connection.query(`DELETE FROM ventas_entrega_detalle WHERE idEntrega = ?`, [idEntrega]);
                await connection.query(`DELETE FROM ventas_entrega WHERE id = ?`, [idEntrega]);

            } else {
                // ---- Cobro directo / mirror de Nota de Crédito histórico ----
                for (const p of pagos) {
                    if (['CHEQUE', 'CREDITO'].includes(p.tipoMetodo)) continue; // ya revertido arriba

                    const { idFondo } = await GetMetodoPago(connection, p.idMetodo);
                    await InsertMovimientoFondo(connection, {
                        idCaja, idFondo, tipo: 'EGRESO', origen: 'AJUSTE',
                        idReferencia: p.idVenta ?? null,
                        tipoReferencia: p.idVenta ? 'VENTA' : null,
                        monto: p.monto,
                        descripcion: `Baja recibo #${idRecibo}` + (p.idVenta ? ` - venta #${p.idVenta}` : ''),
                        usuario: usuarioActivo, idEmpresa: p.idEmpresa
                    } as any);
                }
            }

            // Ventas reales afectadas: excluye mirror de NC (idTComprobante de Nota de
            // Crédito) y filas sin venta (saldo inicial / saldo a favor) - a esas nunca
            // corresponde reponerles Cuenta Corriente.
            const ventasAfectadas = new Set<number>();
            for (const p of pagos) {
                if (p.idVenta != null && !IDS_TCOMPROBANTE_NC.includes(p.idTComprobante)) {
                    ventasAfectadas.add(p.idVenta);
                }
            }

            // Borrado físico de los ventas_pagos de este recibo (ya sin hijos que lo bloqueen)
            await connection.query(`DELETE FROM ventas_pagos WHERE idRecibo = ?`, [idRecibo]);

            // Recalcular cobertura real de cada venta afectada: repone a Cuenta Corriente
            // si quedó sin cobertura real, o deja impaga=0 si otro pago real ya la cubre
            // (mismo caso que recibo #47 del RESUMEN histórico).
            for (const idVenta of ventasAfectadas) {
                await RecalcularCoberturaVenta(connection, idVenta);
            }

            // Marcar el recibo dado de baja
            await connection.query(
                `UPDATE recibos SET fechaBaja = NOW(), observaciones = ? WHERE id = ?`,
                [motivo, idRecibo]
            );

            await connection.commit();
            enTransaccion = false;

            const saldoCliente = await this.ObtenerSaldoCliente(recibo.idCliente);

            return {
                idRecibo,
                idCliente: recibo.idCliente,
                ventasAfectadas: Array.from(ventasAfectadas),
                saldoCliente
            };

        } catch (error) {
            if (enTransaccion) await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }


    async ActualizarPagosVenta(entrega:EntregaDineroVentaDTO, usuario: string): Promise<string>{
        const connection = await db.getConnection();
        try {
            //Iniciamos una transaccion
            await connection.beginTransaction();

            if (!entrega.pagos || entrega.pagos.length === 0) {
                throw new Error("No hay pagos para aplicar");
            }
            
            // La deuda cancelada incluye tanto el monto del método (cheque, efectivo, etc.)
            // como cualquier retención sufrida: para el cliente, ambos cancelan su cuenta
            // corriente por igual (ver InsertRetencion más abajo para el porqué de la
            // separación contable entre uno y otro).
            let deudaCancelada:number = entrega.pagos?.reduce((acc, i) => acc + (i.monto || 0) + (i.retencion?.importe || 0), 0) || 0;
             if (deudaCancelada > entrega.totalDeuda) {
                throw new Error("El monto entregado supera la deuda");
            }

            // Empresa de la venta: en este flujo (a diferencia de EntregaDinero) no hay
            // selector de empresa - siempre se cobra a nombre de la empresa que facturó
            // la venta, así que es el mismo valor que se usa en los movimientos de fondo
            // de abajo y el que se persiste en ventas_entrega.idEmpresa (ver
            // 20260908120000_add_idempresa_ventas_entrega.js / DarBajaRecibo).
            const [[ventaRow]]: any = await connection.query(
                "SELECT idEmpresa FROM ventas WHERE id = ?",
                [entrega.idVenta]
            );

            //Insertamos la cabecera del registro de historial
            const [res] = await connection.query<ResultSetHeader>(
                `
                INSERT INTO ventas_entrega (idCliente, idEmpresa, monto, fecha)
                VALUES (?, ?, ?, NOW())
                `,
                [entrega.idCliente, ventaRow?.idEmpresa ?? null, deudaCancelada]
            );
            const idEntrega = res.insertId;

            //Creamos el recibo
            const [reciboRes] = await connection.query<ResultSetHeader>(
                `
                INSERT INTO recibos 
                (idCliente, fecha, hora, total)
                VALUES (?, CURRENT_DATE, CURRENT_TIME, ?)
                `,
                [
                    entrega.idCliente,
                    deudaCancelada
                ]
            );
            const idRecibo = reciboRes.insertId;
            const usuarioActivo = usuario;

            for (const element of entrega.pagos) {
                // El monto que cancela la venta incluye la retención (si hay): para el
                // cliente es plata que "puso" igual, aunque una parte no la vayamos a
                // cobrar nunca en efectivo/banco.
                const montoRetencion = element.retencion?.importe || 0;
                const montoTotalPago = element.monto + montoRetencion;

                //Insertamos los nuevos pagos
                const insertar = " INSERT INTO ventas_pagos(idVenta, idMetodo, idRecibo, monto, idEntrega) " +
                                " VALUES(?, ?, ?, ?, ?) ";
                const parametrosInsert = [entrega.idVenta, element.idMetodo, idRecibo, montoTotalPago, idEntrega];
                const [pagoResult] = await connection.query<ResultSetHeader>(insertar, parametrosInsert);
                const idVentaPago = pagoResult.insertId;

                //Insertamos los detalle de registro
                await connection.query(
                    `
                    INSERT INTO ventas_entrega_detalle
                    (idEntrega, idVenta, idMetodoAplicado, montoAplicado)
                    VALUES (?, ?, ?, ?)
                    `,
                    [idEntrega, entrega.idVenta, element.idMetodo, montoTotalPago]
                );

                const { idFondo: idFondoDestino, tipo } = await GetMetodoPago(connection, element.idMetodo);
                AsegurarMetodoCobroCliente(tipo, element.idMetodo);

                // Sale de cuenta corriente (esto pasa siempre, sea cual sea el método,
                // por el total incluyendo la retención)
                await InsertMovimientoFondo(connection, {
                    idCaja: entrega.idCaja,
                    idFondo: 4,
                    tipo: 'EGRESO',
                    origen: 'COBRO_CC',
                    idReferencia: entrega.idVenta,
                    monto: montoTotalPago,
                    descripcion: `Cancelación deuda venta #${entrega.idVenta}`,
                    usuario: usuarioActivo,
                    idEmpresa: ventaRow?.idEmpresa
                });

                // Cheque/Crédito: no es plata real todavía, va a "Valores a Acreditar"
                // en vez de entrar directo al fondo del método (igual que en una venta
                // normal, ver RegistrarMovimientosVenta en ventasRepository.ts).
                // Importante: usa element.monto (SIN la retención) - eso es lo único
                // que representa plata/valor real en tránsito.
                const esValorAcreditar = ['CHEQUE', 'CREDITO'].includes(tipo);

                if (esValorAcreditar) {
                    const idFondoValores = await GetIdFondoValoresAcreditar(connection);

                    await InsertMovimientoFondo(connection, {
                        idCaja: entrega.idCaja,
                        idFondo: idFondoValores,
                        tipo: 'INGRESO',
                        origen: 'COBRO_CC',
                        idReferencia: entrega.idVenta,
                        monto: element.monto,
                        descripcion: `Cobro deuda venta #${entrega.idVenta} - ${tipo} pendiente`,
                        usuario: usuarioActivo,
                        idEmpresa: ventaRow?.idEmpresa
                    });

                    const idValor = await InsertValorAcreditar(connection, {
                        idEmpresa: ventaRow?.idEmpresa,
                        idVentaPago,
                        tipo: tipo === 'CREDITO' ? 'TARJETA_CREDITO' : 'CHEQUE',
                        monto: element.monto,
                        // CRÉDITO: el fondo destino es el banco real del método
                        // CHEQUE: null, se elige al momento de acreditar
                        idFondoDestino: tipo === 'CREDITO' ? idFondoDestino : null,
                        usuarioAlta: usuarioActivo
                    });

                    if (tipo === 'CHEQUE' && element.cheque) {
                        await InsertCheque(connection, idValor, element.cheque);
                    }
                } else {
                    // Entra al fondo real
                    await InsertMovimientoFondo(connection, {
                        idCaja: entrega.idCaja,
                        idFondo: idFondoDestino,
                        tipo: 'INGRESO',
                        origen: 'COBRO_CC',
                        idReferencia: entrega.idVenta,
                        monto: element.monto,
                        descripcion: `Cobro deuda venta #${entrega.idVenta}`,
                        usuario: usuarioActivo,
                        idEmpresa: ventaRow?.idEmpresa
                    });
                }

                // Retención sufrida (independiente del método - hoy solo llega desde el
                // front cuando el método es CHEQUE, pero el backend no lo asume). No es
                // plata real: va al fondo virtual "Retenciones Sufridas" en vez de a
                // Valores a Acreditar o al fondo del método.
                if (montoRetencion > 0 && element.retencion) {
                    const idFondoRetenciones = await GetIdFondoRetenciones(connection);

                    await InsertMovimientoFondo(connection, {
                        idCaja: entrega.idCaja,
                        idFondo: idFondoRetenciones,
                        tipo: 'INGRESO',
                        origen: 'COBRO_CC',
                        idReferencia: entrega.idVenta,
                        monto: montoRetencion,
                        descripcion: `Retención ${element.retencion.tipo} sufrida - venta #${entrega.idVenta}`,
                        usuario: usuarioActivo,
                        idEmpresa: ventaRow?.idEmpresa
                    });

                    await InsertRetencion(connection, idVentaPago, element.retencion, usuarioActivo);
                }
            };

           
            if(entrega.totalDeuda == deudaCancelada){
                 //Actualizamos el estado de la venta
                const actualizar = " UPDATE ventas SET " +
                                " impaga = 0 WHERE id = ? ";
                const parametrosUpdate = [entrega.idVenta];
                await connection.query(actualizar, parametrosUpdate);
            }
           
            //Mandamos la transaccion
            await connection.commit();

            return "OK";

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }
}

async function InsertMovimientoFondo(connection, movimiento:MovimientoFondo): Promise<void> {
    try {
        // idEmpresa se agrega acá (jul-2026): el modelo MovimientoFondo ya tenía el
        // campo, pero esta query no lo insertaba - cualquier caller que pasara
        // idEmpresa lo perdía en silencio. Es la causa de que EntregaDinero/
        // ActualizarPagosVenta quedaran sin empresa asignada en el arqueo por
        // empresa (ver conversación jul-2026, fondo BBVA).
        const consulta = `
            INSERT INTO movimientos_fondos
            (
                idCaja,
                idFondo,
                tipo,
                origen,
                idReferencia,
                tipoReferencia,
                monto,
                descripcion,
                usuario,
                idEmpresa
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;

        const parametros = [
            movimiento.idCaja,
            movimiento.idFondo,
            movimiento.tipo,
            movimiento.origen,
            movimiento.idReferencia ?? null,
            movimiento.tipoReferencia ?? null,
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

// Reparte un fragmento (aplicadoInicial, montoAplicado por venta, o remanente a
// saldo a favor) en su porción "cheque" (plata/valor real) y su porción "retención"
// (crédito fiscal, no entra a ningún fondo real), según el ratio global de la
// entrega. Se redondea la porción cheque y la retención se calcula como la
// diferencia, para garantizar que ambas sumen exactamente el fragmento original
// (evita descuadres de centavos por redondeo independiente de cada lado).
function SplitFragmento(fragmento: number, ratioCheque: number): { cheque: number; retencion: number } {
    const cheque = Math.round(fragmento * ratioCheque * 100) / 100;
    const retencion = Math.round((fragmento - cheque) * 100) / 100;
    return { cheque, retencion };
}

async function ObtenerQuery(filtros:any,esTotal:boolean):Promise<string>{
    try {
        //#region VARIABLES
        let query:string;
        let filtro:string = "";
        let paginado:string = "";
    
        let count:string = "";
        let endCount:string = "";
        //#endregion

        // #region FILTROS
        if (filtros.nombre != null && filtros.nombre != "") 
            filtro += " AND c.nombre LIKE '%"+ filtros.nombre.toUpperCase().trim() + "%'";
        if (filtros.condicionIva != null && filtros.condicionIva != "") 
            filtro += " AND c.idCondIva = "+ filtros.condicionIva;
        if (filtros.condicionPago != null && filtros.condicionPago != "") 
            filtro += " AND c.idCondicionPago = "+ filtros.condicionPago;
        if (filtros.documento != null && filtros.documento != 0) 
            filtro += " AND c.documento = " + filtros.documento;
        if (filtros.idCliente != null && filtros.idCliente != 0) 
            filtro += " AND c.id = "+ filtros.idCliente;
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
            `WITH
                -- 🟥 Ventas (deuda real)
                ventas_totales AS (
                    SELECT
                        idCliente,
                        SUM(total) AS totalVentas
                    FROM ventas
                    WHERE fechaBaja IS NULL
                    AND idTComprobante NOT IN (3,8,13,100)
                    -- Excluye Presupuesto/Pedido/Nota de Empaque (sin idTComprobante
                    -- todavía): no son deuda real hasta que se facturan - mismo
                    -- criterio que ObtenerSaldoCliente().
                    AND idProceso IN (${SQL_PROCESOS_CON_SALDO})
                    GROUP BY idCliente
                ),

                -- 🟦 Notas de crédito
                notas_credito AS (
                    SELECT 
                        idCliente,
                        SUM(total) AS totalNC
                    FROM ventas
                    WHERE fechaBaja IS NULL
                    AND idTComprobante IN (3,8,13,100)
                    GROUP BY idCliente
                ),

                -- 💰 Pagos reales (EXCLUYE saldo a favor)
                pagos_ventas AS (
                    SELECT
                        v.idCliente,
                        SUM(vp.monto) AS totalPagos
                    FROM ventas_pagos vp
                    JOIN ventas v ON v.id = vp.idVenta
                    JOIN recibos r ON r.id = vp.idRecibo
                    JOIN metodos_pago mp ON mp.id = vp.idMetodo
                    -- Por tipo, no por id fijo (13 solo es "Saldo a favor" en la
                    -- empresa 1). En la práctica el JOIN con recibos ya deja afuera
                    -- los pagos de saldo a favor (siempre tienen idVenta NULL), así
                    -- que esto es consistencia con el resto de las queries, no un
                    -- bug activo conocido.
                    WHERE mp.tipo <> 'SALDO_FAVOR'
                    AND r.fechaBaja IS NULL
                    GROUP BY v.idCliente
                ),

                -- 💚 Entregas (saldo a favor generado)
                -- Se deriva de ventas_entrega_detalle (tipoAplicacion='SALDO_A_FAVOR'),
                -- no de "ventas_pagos con idVenta NULL": ese criterio también capturaba
                -- la fila-ancla que EntregaDinero genera para cancelar el Saldo Inicial
                -- cuando el método necesita ancla (CHEQUE/CREDITO/retención) - esa plata
                -- ya está reflejada en clientes.inicial (se mutó a 0/menos ahí), así que
                -- contarla de nuevo acá restaba dos veces la misma cancelación, dejando
                -- un crédito fantasma permanente. Tampoco captura ya el Saldo a Favor de
                -- Notas de Crédito (idMetodo=13, sin ventas_entrega): ese se cuenta aparte
                -- vía nc.totalNC, y con el criterio viejo también se duplicaba. Bug real:
                -- Venta #109 / cliente Club Náutico San Isidro, corregido 07/2026.
                entregas AS (
                    SELECT
                        ve.idCliente,
                        SUM(ved.montoAplicado) AS totalEntregas
                    FROM ventas_entrega_detalle ved
                    JOIN ventas_entrega ve ON ve.id = ved.idEntrega
                    JOIN recibos r ON r.id = ved.idRecibo
                    WHERE ved.tipoAplicacion = 'SALDO_A_FAVOR'
                    AND r.fechaBaja IS NULL
                    GROUP BY ve.idCliente
                ),

                -- 📅 Últimos movimientos
                ult_ventas AS (
                    SELECT 
                        idCliente,
                        MAX(TIMESTAMP(fecha, hora)) AS fechaVenta
                    FROM ventas
                    WHERE fechaBaja IS NULL
                    GROUP BY idCliente
                ),

                ult_recibos AS (
                    SELECT 
                        idCliente,
                        MAX(TIMESTAMP(fecha, hora)) AS fechaRecibo
                    FROM recibos
                    WHERE fechaBaja IS NULL
                    GROUP BY idCliente
                )

                SELECT
                    c.id AS idCliente,
                    c.nombre AS cliente,

                    -- 🧾 DEBE
                    (
                        COALESCE(v.totalVentas, 0)
                        + CASE 
                            WHEN COALESCE(c.inicial, 0) > 0 
                            THEN c.inicial 
                            ELSE 0 
                        END
                    ) AS debe,

                    -- 💰 HABER
                    (
                        COALESCE(pv.totalPagos, 0)
                        + COALESCE(e.totalEntregas, 0)
                        + COALESCE(nc.totalNC, 0)
                        + CASE 
                            WHEN COALESCE(c.inicial, 0) < 0 
                            THEN ABS(c.inicial) 
                            ELSE 0 
                        END
                    ) AS haber,

                    -- 💥 SALDO FINAL (CORREGIDO)
                    (
                        COALESCE(c.inicial, 0)
                        + COALESCE(v.totalVentas, 0)
                        - COALESCE(nc.totalNC, 0)
                        - COALESCE(pv.totalPagos, 0)
                        - COALESCE(e.totalEntregas, 0)
                    ) AS saldo,

                    -- 🟢 ESTADO
                    CASE
                        WHEN (
                            COALESCE(c.inicial, 0)
                            + COALESCE(v.totalVentas, 0)
                            - COALESCE(nc.totalNC, 0)
                            - COALESCE(pv.totalPagos, 0)
                            - COALESCE(e.totalEntregas, 0)
                        ) > 0 THEN 'Debe'

                        WHEN (
                            COALESCE(c.inicial, 0)
                            + COALESCE(v.totalVentas, 0)
                            - COALESCE(nc.totalNC, 0)
                            - COALESCE(pv.totalPagos, 0)
                            - COALESCE(e.totalEntregas, 0)
                        ) < 0 THEN 'A Favor'

                        ELSE 'Al Día'
                    END AS estado,

                    -- 📅 Último movimiento
                    GREATEST(
                        COALESCE(uv.fechaVenta, '1900-01-01'),
                        COALESCE(ur.fechaRecibo, '1900-01-01')
                    ) AS ultimoMovimiento

                FROM clientes c

                LEFT JOIN ventas_totales v ON v.idCliente = c.id
                LEFT JOIN notas_credito nc ON nc.idCliente = c.id
                LEFT JOIN pagos_ventas pv ON pv.idCliente = c.id
                LEFT JOIN entregas e ON e.idCliente = c.id
                LEFT JOIN ult_ventas uv ON uv.idCliente = c.id
                LEFT JOIN ult_recibos ur ON ur.idCliente = c.id

                WHERE c.fechaBaja IS NULL
                ${filtro}

                GROUP BY 
                    c.id,
                    c.nombre,
                    c.inicial,
                    v.totalVentas,
                    nc.totalNC,
                    pv.totalPagos,
                    e.totalEntregas,
                    uv.fechaVenta,
                    ur.fechaRecibo

                ORDER BY c.nombre ASC
            ` +
            paginado +
            endCount;
        
        return query;
            
    } catch (error) {
        throw error; 
    }
}

// Mismo query base que ObtenerQuery (mismas CTEs, mismo cálculo de debe/haber/
// saldo/estado), pero sin paginado y agregando HAVING saldo <> 0 para excluir
// las cuentas "Al Día". Se filtra por saldo (numérico) y no por el string
// 'estado' porque HAVING puede referenciar el alias del SELECT y es exactamente
// el mismo criterio que ya determina 'Debe'/'A Favor'/'Al Día' más abajo.
async function ObtenerQueryParaExcel(filtros:any):Promise<string>{
    try {
        let filtro:string = "";

        if (filtros.nombre != null && filtros.nombre != "")
            filtro += " AND c.nombre LIKE '%"+ filtros.nombre.toUpperCase().trim() + "%'";
        if (filtros.condicionIva != null && filtros.condicionIva != "")
            filtro += " AND c.idCondIva = "+ filtros.condicionIva;
        if (filtros.condicionPago != null && filtros.condicionPago != "")
            filtro += " AND c.idCondicionPago = "+ filtros.condicionPago;
        if (filtros.documento != null && filtros.documento != 0)
            filtro += " AND c.documento = " + filtros.documento;
        if (filtros.idCliente != null && filtros.idCliente != 0)
            filtro += " AND c.id = "+ filtros.idCliente;

        return `WITH
                ventas_totales AS (
                    SELECT
                        idCliente,
                        SUM(total) AS totalVentas
                    FROM ventas
                    WHERE fechaBaja IS NULL
                    AND idTComprobante NOT IN (3,8,13,100)
                    -- Excluye Presupuesto/Pedido/Nota de Empaque (sin idTComprobante
                    -- todavía): no son deuda real hasta que se facturan - mismo
                    -- criterio que ObtenerSaldoCliente().
                    AND idProceso IN (${SQL_PROCESOS_CON_SALDO})
                    GROUP BY idCliente
                ),

                notas_credito AS (
                    SELECT
                        idCliente,
                        SUM(total) AS totalNC
                    FROM ventas
                    WHERE fechaBaja IS NULL
                    AND idTComprobante IN (3,8,13,100)
                    GROUP BY idCliente
                ),

                pagos_ventas AS (
                    SELECT
                        v.idCliente,
                        SUM(vp.monto) AS totalPagos
                    FROM ventas_pagos vp
                    JOIN ventas v ON v.id = vp.idVenta
                    JOIN recibos r ON r.id = vp.idRecibo
                    JOIN metodos_pago mp ON mp.id = vp.idMetodo
                    -- Por tipo, no por id fijo - ver mismo comentario en ObtenerQuery().
                    WHERE mp.tipo <> 'SALDO_FAVOR'
                    AND r.fechaBaja IS NULL
                    GROUP BY v.idCliente
                ),

                -- Ver comentario en ObtenerQuery() sobre por qué se deriva de
                -- ventas_entrega_detalle y no de "ventas_pagos con idVenta NULL".
                entregas AS (
                    SELECT
                        ve.idCliente,
                        SUM(ved.montoAplicado) AS totalEntregas
                    FROM ventas_entrega_detalle ved
                    JOIN ventas_entrega ve ON ve.id = ved.idEntrega
                    JOIN recibos r ON r.id = ved.idRecibo
                    WHERE ved.tipoAplicacion = 'SALDO_A_FAVOR'
                    AND r.fechaBaja IS NULL
                    GROUP BY ve.idCliente
                ),

                ult_ventas AS (
                    SELECT
                        idCliente,
                        MAX(TIMESTAMP(fecha, hora)) AS fechaVenta
                    FROM ventas
                    WHERE fechaBaja IS NULL
                    GROUP BY idCliente
                ),

                ult_recibos AS (
                    SELECT
                        idCliente,
                        MAX(TIMESTAMP(fecha, hora)) AS fechaRecibo
                    FROM recibos
                    WHERE fechaBaja IS NULL
                    GROUP BY idCliente
                )

                SELECT
                    c.id AS idCliente,
                    c.nombre AS cliente,

                    (
                        COALESCE(v.totalVentas, 0)
                        + CASE
                            WHEN COALESCE(c.inicial, 0) > 0
                            THEN c.inicial
                            ELSE 0
                        END
                    ) AS debe,

                    (
                        COALESCE(pv.totalPagos, 0)
                        + COALESCE(e.totalEntregas, 0)
                        + COALESCE(nc.totalNC, 0)
                        + CASE
                            WHEN COALESCE(c.inicial, 0) < 0
                            THEN ABS(c.inicial)
                            ELSE 0
                        END
                    ) AS haber,

                    (
                        COALESCE(c.inicial, 0)
                        + COALESCE(v.totalVentas, 0)
                        - COALESCE(nc.totalNC, 0)
                        - COALESCE(pv.totalPagos, 0)
                        - COALESCE(e.totalEntregas, 0)
                    ) AS saldo,

                    CASE
                        WHEN (
                            COALESCE(c.inicial, 0)
                            + COALESCE(v.totalVentas, 0)
                            - COALESCE(nc.totalNC, 0)
                            - COALESCE(pv.totalPagos, 0)
                            - COALESCE(e.totalEntregas, 0)
                        ) > 0 THEN 'Debe'

                        WHEN (
                            COALESCE(c.inicial, 0)
                            + COALESCE(v.totalVentas, 0)
                            - COALESCE(nc.totalNC, 0)
                            - COALESCE(pv.totalPagos, 0)
                            - COALESCE(e.totalEntregas, 0)
                        ) < 0 THEN 'A Favor'

                        ELSE 'Al Día'
                    END AS estado,

                    GREATEST(
                        COALESCE(uv.fechaVenta, '1900-01-01'),
                        COALESCE(ur.fechaRecibo, '1900-01-01')
                    ) AS ultimoMovimiento

                FROM clientes c

                LEFT JOIN ventas_totales v ON v.idCliente = c.id
                LEFT JOIN notas_credito nc ON nc.idCliente = c.id
                LEFT JOIN pagos_ventas pv ON pv.idCliente = c.id
                LEFT JOIN entregas e ON e.idCliente = c.id
                LEFT JOIN ult_ventas uv ON uv.idCliente = c.id
                LEFT JOIN ult_recibos ur ON ur.idCliente = c.id

                WHERE c.fechaBaja IS NULL
                ${filtro}

                GROUP BY
                    c.id,
                    c.nombre,
                    c.inicial,
                    v.totalVentas,
                    nc.totalNC,
                    pv.totalPagos,
                    e.totalEntregas,
                    uv.fechaVenta,
                    ur.fechaRecibo

                HAVING saldo <> 0

                ORDER BY c.nombre ASC
            `;

    } catch (error) {
        throw error;
    }
}

async function ObtenerQueryVentasCliente(filtros:any,esTotal:boolean,esReporte:boolean=false):Promise<string>{
    try {
        //#region VARIABLES
        let query:string;
        let filtro:string = "";
        let paginado:string = "";
    
        let count:string = "";
        let endCount:string = "";
        //#endregion

        // #region FILTROS
        if (filtros.proceso != null && filtros.proceso != '') 
            filtro += " AND proceso = '" + filtros.proceso + "'";
        if (filtros.fechas?.length === 2) {
            const desde = moment.utc(filtros.fechas[0]).format('YYYY-MM-DD');
            const hasta = moment.utc(filtros.fechas[1]).add(1, 'day').format('YYYY-MM-DD');

            filtro += ` AND fecha >= '${desde}' AND fecha < '${hasta}'`;
        }
        // #endregion

        if(!esReporte){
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
        }
        
        //Arma la Query con el paginado y los filtros correspondientes
        //
        // La columna "saldo" debe mostrar el saldo ACUMULADO del cliente hasta ese
        // movimiento (como un extracto bancario), no el monto individual del
        // movimiento. Por eso cada subquery del UNION ahora expone ese monto como
        // "movimiento" (con signo: debe suma, haber resta), y una capa intermedia
        // calcula el acumulado real con una window function, siempre en orden
        // cronológico (fecha ASC, orden_tipo ASC) - independiente del orden en que
        // se muestre después (DESC para la grilla, ASC para el reporte impreso).
        // El filtro de fechas/proceso se aplica recién en la capa más externa, para
        // no alterar el acumulado histórico real aunque se esté filtrando la vista.
        query = count +
            `SELECT *
                FROM (
                    SELECT
                        m.*,
                        SUM(m.movimiento) OVER (
                            ORDER BY m.fecha ASC, m.orden_tipo ASC
                            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                        ) AS saldo
                    FROM (
                        -- ================= SALDO INICIAL =================
                        SELECT
                            0 AS id,
                            0 AS nroProceso,
                            'INICIAL' AS proceso,
                            '' AS fecha,

                            'SALDO ANTERIOR' AS comprobante,

                            'INICIAL' AS tipo,

                            CASE
                                WHEN c.inicialHIstorico > 0 THEN c.inicialHIstorico
                                ELSE 0
                            END AS debe,

                            CASE
                                WHEN c.inicialHIstorico < 0 THEN ABS(c.inicialHIstorico)
                                ELSE 0
                            END AS haber,

                            c.inicialHIstorico AS movimiento,

                            'INICIAL' AS estado,
                            '' AS referencia,
                            '' AS observaciones,
                            0 AS orden_tipo,
                            0 AS sinCargo

                        FROM clientes c
                        WHERE c.id = ${filtros.cliente}
                        AND c.fechaBaja IS NULL

                        UNION ALL

                        -- ================= VENTAS (DEBE) =================
                        SELECT
                            v.id,
                            v.nroProceso,
                            tp.descripcion AS proceso,
                            CONCAT(DATE(v.fecha), ' ', TIME_FORMAT(v.hora, '%H:%i:%s')) AS fecha,
                            CASE
                                -- 99 = Sin Comprobante, 100 = NC X, 101 = ND X (nota-debito-x.component.ts,
                                -- interna, no pasa por AFIP/ARCA) - ninguna de las tres genera fila en
                                -- ventas_factura, por eso vf.ticket es NULL y sin este caso especial el
                                -- N° de comprobante quedaba en 0000-00000000 (mismo fix que NC X).
                                WHEN v.idTComprobante NOT IN (99, 100, 101) THEN
                                    CONCAT(
                                        tc.descripcion, ' ',
                                        LPAD(COALESCE(vf.ptoVenta, 0), 4, '0'), '-',
                                        LPAD(COALESCE(vf.ticket, 0), 8, '0')
                                    )
                                ELSE
                                    CONCAT(
                                        tp.descripcion, ' ',
                                        LPAD(9999, 4, '0'), '-',
                                        LPAD(COALESCE(v.nroProceso, 0), 8, '0')
                                    )
                            END AS comprobante,
                            tc.descripcion AS tipo,
                            v.total AS debe,
                            0 AS haber,
                            v.total AS movimiento,
                            CASE
                                WHEN COALESCE(p.totalPagos, 0) >= v.total THEN 'PAGADA'
                                ELSE 'CON DEUDA'
                            END AS estado,
                            '--' AS referencia,
                            -- Motivo de una ND X (ej. "CARGO POR DEPÓSITO", ver observacion en
                            -- ventas) - antes esta columna estaba hardcodeada en '' porque el único
                            -- consumidor de "observacion" hasta ahora era el bucket NOTAS/A FAVOR
                            -- (NC), pero la ND X cae en ESTE bucket (no es un idTComprobante IN
                            -- (3,8,13,100)), así que sin este cambio su motivo no se veía en el extracto.
                            COALESCE(v.observacion, '') AS observaciones,
                            1 AS orden_tipo,
                            0 AS sinCargo
                        FROM ventas v
                        LEFT JOIN ventas_factura vf ON vf.idVenta = v.id
                        LEFT JOIN tipos_comprobantes tc ON tc.id = v.idTComprobante
                        LEFT JOIN procesos_venta tp ON tp.id = v.idProceso
                        LEFT JOIN (
                            SELECT
                                vp.idVenta,
                                SUM(vp.monto) AS totalPagos
                            FROM ventas_pagos vp
                            JOIN metodos_pago mp ON mp.id = vp.idMetodo
                            -- Por tipo, no por id: (9, 12) son ids fijos de "Saldo a
                            -- favor"/"Cuenta Corriente" válidos solo para la empresa 1.
                            -- metodos_pago está scopeada por empresa, así que en el
                            -- resto de las empresas esos ids no existen o pertenecen a
                            -- otro método, y el pago CC se contaba como plata real acá,
                            -- mostrando 'PAGADA' en vez de 'CON DEUDA'. Bug real:
                            -- Venta #87 (empresa 6) y #120 (empresa 6), corregido 07/2026.
                            WHERE mp.tipo NOT IN ('SALDO_FAVOR', 'CUENTA_CORRIENTE')
                            GROUP BY vp.idVenta
                        ) p ON p.idVenta = v.id
                        WHERE v.fechaBaja IS NULL
                        AND v.idCliente = ${filtros.cliente}
                        -- Lista blanca: la Entrega sin cargo (8) usa idTComprobante 99 y entraría como deuda.
                        AND v.idProceso IN (${SQL_PROCESOS_CON_SALDO})
                        AND v.idTComprobante NOT IN (3, 8, 13, 100)

                        UNION ALL

                        -- ================= NOTAS / A FAVOR =================
                        SELECT
                            v.id,
                            v.nroProceso,
                            tp.descripcion AS proceso,
                            CONCAT(DATE(v.fecha), ' ', TIME_FORMAT(v.hora, '%H:%i:%s')) AS fecha,
                            CASE
                                WHEN v.idTComprobante = 100 THEN
                                    CONCAT(
                                        tc.descripcion, ' ',
                                        LPAD(12, 4, '0'), '-',
                                        LPAD(COALESCE(v.nroProceso, 0), 8, '0')
                                    )
                                ELSE
                                    CONCAT(
                                        tc.descripcion, ' ',
                                        LPAD(COALESCE(vf.ptoVenta, 0), 4, '0'), '-',
                                        LPAD(COALESCE(vf.ticket, 0), 8, '0')
                                    )
                            END,
                            tc.descripcion,
                            0,
                            v.total,
                            -v.total AS movimiento,
                            'A FAVOR',
                            CONCAT(v.tipoRelacionado, ' # ', v.nroRelacionado),
                            -- Motivo de una NC "sin productos" (Adelanto de producción/Saldo
                            -- orden de compra, ver observacion en ventas). Vacío para el resto
                            -- de las notas/comprobantes A FAVOR, que no cargan este campo.
                            COALESCE(v.observacion, '') AS observaciones,
                            3 AS orden_tipo,
                            0 AS sinCargo
                        FROM ventas v
                        LEFT JOIN ventas_factura vf ON vf.idVenta = v.id
                        LEFT JOIN tipos_comprobantes tc ON tc.id = v.idTComprobante
                        LEFT JOIN procesos_venta tp ON tp.id = v.idProceso
                        WHERE v.fechaBaja IS NULL
                        AND v.idCliente = ${filtros.cliente}
                        AND v.idTComprobante IN (3, 8, 13, 100)

                        UNION ALL

                        -- ================= RECIBOS =================
                        SELECT
                            r.id,
                            r.id AS nroProceso,
                            'RECIBO' AS tipo,
                            CONCAT(DATE(r.fecha), ' ', TIME_FORMAT(r.hora, '%H:%i:%s')) AS fecha,

                            CONCAT(
                                'RECIBO # ',
                                LPAD(r.ptoVenta, 4, '0'), '-',
                                LPAD(r.id, 8, '0')
                            ) AS descripcion,

                            'RECIBO' AS proceso,
                            0,
                            r.total,
                            -r.total AS movimiento,
                            '',

                            CASE
                                WHEN COUNT(DISTINCT v.id) = 1 THEN
                                    MAX(CONCAT(pv.descripcion, ' # ', v.nroProceso))
                                WHEN COUNT(DISTINCT v.id) > 1 THEN
                                    CONCAT('VARIAS VENTAS (', COUNT(DISTINCT v.id), ')')
                                ELSE
                                    ''
                            END AS referencia,
                            r.observaciones AS observaciones,
                            2 AS orden_tipo,
                            0 AS sinCargo

                        FROM recibos r
                        LEFT JOIN ventas_pagos vp ON vp.idRecibo = r.id
                        LEFT JOIN ventas v ON v.id = vp.idVenta
                        LEFT JOIN procesos_venta pv ON pv.id = v.idProceso

                        WHERE r.fechaBaja IS NULL
                        AND r.idCliente = ${filtros.cliente}

                        GROUP BY r.id, r.fecha, r.hora, r.total

                        UNION ALL

                        -- ================= ENTREGAS SIN CARGO / OBSEQUIOS (solo informativo) =================
                        -- Dic-2026 (pedido del cliente): figuran en el extracto con el nombre del proceso pero NO suman al
                        -- saldo (debe = haber = movimiento = 0). El importe va en "sinCargo": + en la ESC/Obsequio, - en su
                        -- devolución. Lista aparte de SQL_PROCESOS_CON_SALDO a propósito: el saldo, Fondos y estadísticas no
                        -- se enteran de estas filas.
                        SELECT
                            v.id,
                            v.nroProceso,
                            tp.descripcion AS proceso,
                            CONCAT(DATE(v.fecha), ' ', TIME_FORMAT(v.hora, '%H:%i:%s')) AS fecha,
                            CONCAT(tp.descripcion, ' ', LPAD(9999, 4, '0'), '-', LPAD(COALESCE(v.nroProceso, 0), 8, '0')) AS comprobante,
                            tp.descripcion AS tipo,
                            0 AS debe,
                            0 AS haber,
                            0 AS movimiento,
                            'SIN CARGO' AS estado,
                            CASE
                                WHEN v.idProceso IN (${SQL_PROCESOS_DEVOLUCION_SIN_CARGO}) THEN CONCAT(v.tipoRelacionado, ' # ', v.nroRelacionado)
                                ELSE '--'
                            END AS referencia,
                            COALESCE(v.observacion, '') AS observaciones,
                            4 AS orden_tipo,
                            ${SQL_IMPORTE_SIN_CARGO} AS sinCargo
                        FROM ventas v
                        LEFT JOIN procesos_venta tp ON tp.id = v.idProceso
                        WHERE v.fechaBaja IS NULL
                        AND v.idCliente = ${filtros.cliente}
                        AND v.idProceso IN (${SQL_PROCESOS_SIN_CARGO_Y_DEVOLUCION})
                    ) m
                ) movimientos
                WHERE 1 = 1
                ${filtro}
                ORDER BY
                    fecha ${esReporte ? 'ASC' : 'DESC'},
                    orden_tipo ${esReporte ? 'ASC' : 'DESC'}
            ` +
            paginado +
            endCount;

        return query;

    } catch (error) {
        throw error;
    }
}

async function ObtenerVentasImpagas(connection, idCliente:number){
    try {
        // El JOIN excluye los pagos tipo CUENTA_CORRIENTE (no es plata real, es
        // justamente la deuda que esta función tiene que exponer para poder
        // cobrarla). Sin este filtro, una venta 100% financiada a CC calculaba
        // pagado=total -> deuda=0 y EntregaDinero la saltaba en silencio, aunque
        // impaga=1 - la deuda quedaba invisible para el circuito de cobro.
        // Bug real: Venta #109, cliente Club Náutico San Isidro, corregido 07/2026.
        const consulta = " SELECT v.id, v.total, IFNULL(SUM(vp.monto), 0) AS pagado " +
                         " FROM ventas v " +
                         " LEFT JOIN ventas_pagos vp " +
                         "   ON vp.idVenta = v.id " +
                         "   AND vp.idMetodo NOT IN (SELECT id FROM metodos_pago WHERE tipo = 'CUENTA_CORRIENTE') " +
                         " WHERE v.impaga = 1 " +
                         " AND v.idCliente = ? " +
                         " GROUP BY v.id " +
                         " ORDER BY v.fecha ASC ";

        const [rows] = await connection.query(consulta, [idCliente])
        return [rows][0];

    } catch (error) {
        throw error;
    }
}

// Pagos asociados a un recibo, con el tipo de método resuelto y el idTComprobante
// de la venta relacionada (para detectar mirror de Nota de Crédito) - usado por
// DarBajaRecibo para identificar el origen del recibo (cobro directo / Entrega de
// Dinero / mirror de NC) antes de revertirlo.
async function ObtenerPagosRecibo(connection, idRecibo: number) {
    const [rows]: any = await connection.query(
        `
        SELECT
            vp.id, vp.idVenta, vp.idMetodo, vp.monto, vp.idEntrega,
            mp.tipo AS tipoMetodo,
            v.idTComprobante,
            v.idEmpresa
        FROM ventas_pagos vp
        JOIN metodos_pago mp ON mp.id = vp.idMetodo
        LEFT JOIN ventas v ON v.id = vp.idVenta
        WHERE vp.idRecibo = ?
        `,
        [idRecibo]
    );
    return rows;
}

// Crédito de "saldo a favor" disponible de un cliente: pool neteado (no hay
// tracking por lote en el esquema), usado por DarBajaRecibo para chequear que el
// saldo a favor generado por una Entrega de Dinero no esté ya (parcial o
// totalmente) consumido antes de permitir revertirla. Mismas fuentes que
// ObtenerQuery()/ObtenerSaldoCliente() para "entregas" (ventas_entrega_detalle
// tipoAplicacion='SALDO_A_FAVOR') y "notas_credito" (idTComprobante IN (3,8,13,100)),
// menos lo ya consumido vía pagos con método tipo='SALDO_FAVOR'.
async function CreditoDisponibleCliente(connection, idCliente: number): Promise<number> {
    const [[fila]]: any = await connection.query(
        `
        SELECT
            (
                COALESCE((
                    SELECT SUM(ved.montoAplicado)
                    FROM ventas_entrega_detalle ved
                    JOIN ventas_entrega ve ON ve.id = ved.idEntrega
                    WHERE ve.idCliente = ? AND ved.tipoAplicacion = 'SALDO_A_FAVOR'
                ), 0)
                +
                COALESCE((
                    SELECT SUM(v.total)
                    FROM ventas v
                    WHERE v.idCliente = ? AND v.idTComprobante IN (3,8,13,100) AND v.fechaBaja IS NULL
                ), 0)
                -
                COALESCE((
                    SELECT SUM(vp.monto)
                    FROM ventas_pagos vp
                    JOIN ventas v ON v.id = vp.idVenta
                    JOIN metodos_pago mp ON mp.id = vp.idMetodo
                    WHERE v.idCliente = ? AND mp.tipo = 'SALDO_FAVOR'
                ), 0)
            ) AS creditoDisponible
        `,
        [idCliente, idCliente, idCliente]
    );
    return Number(fila.creditoDisponible);
}

// Recalcula si una venta quedó con cobertura real (Efectivo/Débito/Transferencia/
// Cheque/Crédito, excluyendo Cuenta Corriente) después de que DarBajaRecibo borró
// los ventas_pagos de un recibo dado de baja. Si falta cobertura, repone la
// diferencia como Cuenta Corriente (mismo criterio que ya usa el alta de venta) y
// marca impaga=1; si ya está cubierta por otro pago real (ej. recibo #47 del
// RESUMEN histórico), deja impaga=0 sin tocar nada más.
async function RecalcularCoberturaVenta(connection, idVenta: number): Promise<void> {
    const [[venta]]: any = await connection.query(
        `SELECT id, total, idEmpresa FROM ventas WHERE id = ? FOR UPDATE`,
        [idVenta]
    );
    if (!venta) return;

    const [[cobertura]]: any = await connection.query(
        `
        SELECT COALESCE(SUM(vp.monto), 0) AS pagado
        FROM ventas_pagos vp
        JOIN metodos_pago mp ON mp.id = vp.idMetodo
        WHERE vp.idVenta = ? AND mp.tipo <> 'CUENTA_CORRIENTE'
        `,
        [idVenta]
    );

    const faltante = Number(venta.total) - Number(cobertura.pagado);

    if (faltante > 0.01) {
        const [[metodoCC]]: any = await connection.query(
            `SELECT id FROM metodos_pago WHERE idEmpresa = ? AND tipo = 'CUENTA_CORRIENTE' LIMIT 1`,
            [venta.idEmpresa]
        );
        if (!metodoCC) {
            throw { status: 500, message: `No se encontró el método Cuenta Corriente para la empresa ${venta.idEmpresa}.` };
        }

        await connection.query(
            `INSERT INTO ventas_pagos (idVenta, idMetodo, monto, idRecibo) VALUES (?, ?, ?, NULL)`,
            [idVenta, metodoCC.id, faltante]
        );
        await connection.query(`UPDATE ventas SET impaga = 1 WHERE id = ?`, [idVenta]);
    } else {
        await connection.query(`UPDATE ventas SET impaga = 0 WHERE id = ?`, [idVenta]);
    }
}

export const CuentasRepo = new CuentasRepository();