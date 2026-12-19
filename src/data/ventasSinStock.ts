// Factura fiscal "sin movimiento de stock" (dic-2026). Ver migración 20261216120000_add_sin_movimiento_stock.
// Una Factura A/B/C o una Cotización directa (sin documento relacionado) con productos reales que hace todo el
// circuito normal (cliente, pagos, CAE si corresponde) pero NUNCA toca el stock. Solo para usuarios con usuarios.permiteFacturaSinStock = 1.
// Acá vive la validación (el front solo oculta el tilde) y la consulta que usa la NC para saber si la factura
// original nunca descontó stock (en ese caso la NC tampoco lo devuelve).
import { PoolConnection } from 'mysql2/promise';
import { IdProceso } from '../models/ventaEstados';
import { TipoComprobante } from '../models/objFacturar';
import { Venta } from '../models/Venta';

const COMPROBANTES_FACTURA_FISCAL = [TipoComprobante.FACTURA_A, TipoComprobante.FACTURA_B, TipoComprobante.FACTURA_C];

// Procesos donde existe la opción: Factura fiscal A/B/C y Cotización (dic-2026). Se usa también para decidir si la
// venta que se guarda no mueve stock (ver AgregarBody/ModificarBody).
export function AdmiteSinMovimientoStock(venta: Venta): boolean {
    if (venta.idProceso === IdProceso.COTIZACION) return true;
    return venta.idProceso === IdProceso.FACTURA && COMPROBANTES_FACTURA_FISCAL.includes(venta.idTipoComprobante as number);
}

// Devuelve el mensaje de error (mismo contrato que ValidarPermisoSinProductos) o null si está todo bien.
// Si la venta no trae el flag no valida nada. Se lee el permiso de la base en cada emisión, no del token, para
// que un cambio de permiso valga al instante.
export async function ValidarSinMovimientoStock(connection: PoolConnection, venta: Venta, usuario?: string): Promise<string | null> {
    if (!venta.sinMovimientoStock) return null;

    if (!AdmiteSinMovimientoStock(venta))
        return 'La opción "sin movimiento de stock" solo se permite en una Factura A, B o C o en una Cotización.';

    if (venta.nroRelacionado)
        return 'La opción "sin movimiento de stock" solo se permite en facturas directas, sin documento relacionado.';

    const MENSAJE = 'Tu usuario no tiene permiso para emitir facturas sin movimiento de stock.';
    if (!usuario) return MENSAJE;

    const [rows]: any = await connection.query(
        'SELECT permiteFacturaSinStock FROM usuarios WHERE usuario = ? LIMIT 1',
        [usuario]
    );
    const habilitado = Array.isArray(rows) && rows.length > 0 && Number(rows[0].permiteFacturaSinStock) === 1;
    return habilitado ? null : MENSAJE;
}

// True si la venta que se está guardando es una NC cuyo comprobante original (Factura o Cotización) se emitió sin
// movimiento de stock. El original se busca por nroProceso + tipoRelacionado (el nroProceso es único por proceso,
// no entre procesos); sin tipoRelacionado se asume Factura, como siempre.
export async function NotaCreditoSobreFacturaSinStock(connection: PoolConnection, venta: Venta): Promise<boolean> {
    if (venta.idProceso !== IdProceso.NOTA_CREDITO || !venta.nroRelacionado) return false;
    const [rows]: any = await connection.query(
        `SELECT v.sinMovimientoStock FROM ventas v
         WHERE v.idProceso IN (?, ?) AND v.nroProceso = ?
           AND (SELECT pv.descripcion FROM procesos_venta pv WHERE pv.id = v.idProceso) = ?
         LIMIT 1`,
        [IdProceso.FACTURA, IdProceso.COTIZACION, venta.nroRelacionado, venta.tipoRelacionado || 'FACTURA']
    );
    return Array.isArray(rows) && rows.length > 0 && Number(rows[0].sinMovimientoStock) === 1;
}
