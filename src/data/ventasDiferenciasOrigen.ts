// Registro de diferencias de una Nota de Empaque contra su origen (Pedido/Presupuesto), dic-2026.
// Ver DISENO-ne-editable-con-registro-dic2026.md y la migracion
// 20261214120000_add_diferencias_origen_ventas.
//
// Modulo PURO a proposito (sin acceso a base ni imports de ventasRepository): lo usa
// ventasRepository.ts, que carga el origen de la base y persiste el resultado. Asi no hay
// import circular y la comparacion se prueba sin base (scripts/test-diferencias-origen.ts).
//
// Que cuenta como diferencia: producto, cantidad, talles (t1..t10), servicios y DESCUENTO (dic-2026, decision
// de Nahu: la NE desde Pedido tiene el descuento editable y si se toca queda marcada como modificada). El PRECIO
// no cuenta (decision de Nahu, igual que la comparacion de items que hacia ValidarNotaEmpaqueDesdePedido).
// Descuento: el general (valor y tipo de la cabecera) y, si ninguno de los dos lados tiene general, el % efectivo
// por producto/servicio (importeDescuento / total, agrupado igual que la cantidad). Con descuento general los
// importes por item son ese general repartido, por eso no se comparan aparte.

import { TipoRelacionado } from '../models/ventaEstados';

export interface LineaProducto {
    tipoItem: string;              // 'CATALOGO' | 'PRESUPUESTO' (ver TipoItemVenta). Va en la identidad: los ids de las dos tablas se pisan.
    idProducto: number;
    nombre: string;
    idLineaTalle: number | null;
    cantidad: number;
    talles: number[];              // 10 posiciones, t1..t10
    total: number;                 // importe bruto de la linea (base del % de descuento)
    importeDescuento: number;
}

export interface LineaServicio {
    idServicio: number;
    nombre: string;
    cantidad: number;
    total: number;
    importeDescuento: number;
}

export interface Contenido {
    productos: LineaProducto[];
    servicios: LineaServicio[];
    descuentoGeneral: { valor: number; tipo: number | null };
}

export interface CantidadYTalles {
    cantidad: number;
    talles: number[];
}

export interface DiferenciasOrigen {
    origen: { tipo: string; nro: number };
    agregados: string[];
    quitados: string[];
    cambiados: { item: string; idLineaTalle: number | null; antes: CantidadYTalles; despues: CantidadYTalles }[];
    // Solo si cambio el descuento (dic-2026). `general`: descuento de cabecera. `items`: % efectivo por item.
    descuentos?: {
        general?: { antes: { valor: number; tipo: number | null }; despues: { valor: number; tipo: number | null } };
        items: { item: string; antes: number; despues: number }[];
    };
}

interface Agrupado extends CantidadYTalles {
    nombre: string;
    idLineaTalle: number | null;
    total: number;
    importeDescuento: number;
}

// Tolerancia en puntos porcentuales: el importeDescuento se guarda redondeado a centavos.
const TOLERANCIA_PCT = 0.1;

function pctDescuento(a: Agrupado): number {
    return a.total > 0 ? Math.round((a.importeDescuento / a.total) * 10000) / 100 : 0;
}

function agrupar(contenido: Contenido): Map<string, Agrupado> {
    const mapa = new Map<string, Agrupado>();
    for (const p of contenido.productos) {
        const clave = `P|${p.tipoItem}|${p.idProducto}`;
        const previo = mapa.get(clave);
        if (!previo) {
            mapa.set(clave, { nombre: p.nombre, idLineaTalle: p.idLineaTalle, cantidad: p.cantidad, talles: [...p.talles], total: p.total, importeDescuento: p.importeDescuento });
        } else {
            // Mismo producto en mas de una linea: se suma cantidad y cada talle antes de comparar.
            previo.cantidad += p.cantidad;
            previo.total += p.total;
            previo.importeDescuento += p.importeDescuento;
            previo.talles = previo.talles.map((v, i) => v + (p.talles[i] ?? 0));
        }
    }
    for (const s of contenido.servicios) {
        const clave = `S|${s.idServicio}`;
        const previo = mapa.get(clave);
        if (!previo) mapa.set(clave, { nombre: s.nombre, idLineaTalle: null, cantidad: s.cantidad, talles: [], total: s.total, importeDescuento: s.importeDescuento });
        else { previo.cantidad += s.cantidad; previo.total += s.total; previo.importeDescuento += s.importeDescuento; }
    }
    return mapa;
}

function igualesCantidadYTalles(a: CantidadYTalles, b: CantidadYTalles): boolean {
    if (a.cantidad !== b.cantidad) return false;
    const largo = Math.max(a.talles.length, b.talles.length);
    for (let i = 0; i < largo; i++) {
        if ((a.talles[i] ?? 0) !== (b.talles[i] ?? 0)) return false;
    }
    return true;
}

/**
 * Compara el contenido de la NE (actual) contra el de su origen. null si son iguales; si no,
 * las diferencias (sin el campo `origen`, que lo completa quien conoce el documento de origen).
 */
export function CalcularDiferencias(origen: Contenido, actual: Contenido): Omit<DiferenciasOrigen, 'origen'> | null {
    const enOrigen = agrupar(origen);
    const enActual = agrupar(actual);
    const agregados: string[] = [];
    const quitados: string[] = [];
    const cambiados: DiferenciasOrigen['cambiados'] = [];

    for (const [clave, o] of enOrigen) {
        const a = enActual.get(clave);
        if (!a) quitados.push(o.nombre);
        else if (!igualesCantidadYTalles(o, a))
            cambiados.push({
                item: o.nombre,
                idLineaTalle: o.idLineaTalle,
                antes: { cantidad: o.cantidad, talles: o.talles },
                despues: { cantidad: a.cantidad, talles: a.talles },
            });
    }
    for (const [clave, a] of enActual) {
        if (!enOrigen.has(clave)) agregados.push(a.nombre);
    }

    // Descuento (dic-2026). Items agregados/quitados ya salen en sus listas: el % solo se compara en los que estan en ambos.
    let descuentos: DiferenciasOrigen['descuentos'];
    const dgO = origen.descuentoGeneral;
    const dgA = actual.descuentoGeneral;
    const generalCambio = dgO.valor !== dgA.valor || (dgO.valor > 0 && dgO.tipo !== dgA.tipo);
    const itemsDescuento: { item: string; antes: number; despues: number }[] = [];
    if (dgO.valor <= 0 && dgA.valor <= 0) {
        for (const [clave, o] of enOrigen) {
            const a = enActual.get(clave);
            if (!a) continue;
            const antes = pctDescuento(o);
            const despues = pctDescuento(a);
            if (Math.abs(antes - despues) > TOLERANCIA_PCT) itemsDescuento.push({ item: o.nombre, antes, despues });
        }
    }
    if (generalCambio || itemsDescuento.length > 0) {
        descuentos = { items: itemsDescuento };
        if (generalCambio) descuentos.general = { antes: dgO, despues: dgA };
    }

    if (agregados.length === 0 && quitados.length === 0 && cambiados.length === 0 && !descuentos) return null;
    return descuentos ? { agregados, quitados, cambiados, descuentos } : { agregados, quitados, cambiados };
}

/**
 * Convierte el contenido de una venta (payload que llega del front o venta cargada de la base:
 * ambos tienen la forma ProductosVenta/ServiciosVenta de models/Venta.ts) al formato comparable.
 * Tipo estructural a proposito: este modulo no importa nada de la base ni de ventasRepository.
 */
export function ContenidoDeVenta(venta: { productos?: any[]; servicios?: any[]; descuento?: any; idTipoDescuento?: any }): Contenido {
    const productos: LineaProducto[] = (venta.productos ?? []).map(p => ({
        // Igual que InsertProductoVenta: solo PRESUPUESTO se guarda como tal, todo lo demas es CATALOGO.
        tipoItem: p.tipoItem === 'PRESUPUESTO' ? 'PRESUPUESTO' : 'CATALOGO',
        idProducto: Number(p.idProducto),
        nombre: p.nomProducto ?? p.descripcion ?? '',
        idLineaTalle: p.idLineaTalle ?? null,
        cantidad: Number(p.cantidad) || 0,
        // `|| 0` y no `?? 0`: ObtenerProductosVenta hace parseInt de t1..t10 y un NULL de la base llega como NaN.
        talles: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => Number(p[`t${i}`]) || 0),
        total: Number(p.total) || 0,
        importeDescuento: Number(p.importeDescuento) || 0,
    }));
    const servicios: LineaServicio[] = (venta.servicios ?? []).map(s => ({
        idServicio: Number(s.idServicio),
        nombre: s.nomServicio ?? '',
        cantidad: Number(s.cantidad ?? 0),
        total: Number(s.total) || 0,
        importeDescuento: Number(s.importeDescuento) || 0,
    }));
    const valor = Number(venta.descuento) || 0;
    return { productos, servicios, descuentoGeneral: { valor, tipo: valor > 0 && venta.idTipoDescuento != null ? Number(venta.idTipoDescuento) : null } };
}

export type DecisionRegistroOrigen =
    | { accion: 'limpiar' }      // la NE no tiene origen Pedido/Presupuesto: flag 0 y detalle NULL
    | { accion: 'omitir' }       // hay relacion pero el origen no se encuentra: no tocar lo ya guardado
    | { accion: 'registrar'; modificada: 0 | 1; diferencias: string | null };

/**
 * Decide que hacer con el registro de una NE al guardarla. Pura: ventasRepository.ts carga el
 * origen de la base (`origen`, null si no se encontro) y persiste lo que esto devuelve.
 *  - Sin relacion con un Pedido/Presupuesto (o con otro tipo): 'limpiar'.
 *  - Con relacion pero origen no encontrado o dado de baja: 'omitir' (el guardado no falla).
 *  - Con origen: 'registrar'; si coincide queda 0/NULL (no queda "modificada" para siempre).
 */
export function DecidirRegistroOrigen(args: {
    tipoRelacionado?: string;
    nroRelacionado?: number;
    origen: { origen: { tipo: string; nro: number }; contenido: Contenido } | null;
    actual: Contenido;
}): DecisionRegistroOrigen {
    const aplica = (args.tipoRelacionado === TipoRelacionado.PEDIDO || args.tipoRelacionado === TipoRelacionado.PRESUPUESTO)
        && !!args.nroRelacionado;
    if (!aplica) return { accion: 'limpiar' };
    if (!args.origen) return { accion: 'omitir' };
    const dif = CalcularDiferencias(args.origen.contenido, args.actual);
    if (!dif) return { accion: 'registrar', modificada: 0, diferencias: null };
    const detalle: DiferenciasOrigen = { origen: args.origen.origen, ...dif };
    return { accion: 'registrar', modificada: 1, diferencias: JSON.stringify(detalle) };
}
