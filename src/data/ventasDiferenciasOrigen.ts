// Registro de diferencias de una Nota de Empaque contra su origen (Pedido/Presupuesto), dic-2026.
// Ver DISENO-ne-editable-con-registro-dic2026.md y la migracion
// 20261214120000_add_diferencias_origen_ventas.
//
// Modulo PURO a proposito (sin acceso a base ni imports de ventasRepository): lo usa
// ventasRepository.ts, que carga el origen de la base y persiste el resultado. Asi no hay
// import circular y la comparacion se prueba sin base (scripts/test-diferencias-origen.ts).
//
// Que cuenta como diferencia: producto, cantidad, talles (t1..t10) y servicios. El PRECIO no
// cuenta (decision de Nahu, igual que la comparacion de items que hacia
// ValidarNotaEmpaqueDesdePedido), por eso las lineas no tienen precio.

import { TipoRelacionado } from '../models/ventaEstados';

export interface LineaProducto {
    tipoItem: string;              // 'CATALOGO' | 'PRESUPUESTO' (ver TipoItemVenta). Va en la identidad: los ids de las dos tablas se pisan.
    idProducto: number;
    nombre: string;
    idLineaTalle: number | null;
    cantidad: number;
    talles: number[];              // 10 posiciones, t1..t10
}

export interface LineaServicio {
    idServicio: number;
    nombre: string;
    cantidad: number;
}

export interface Contenido {
    productos: LineaProducto[];
    servicios: LineaServicio[];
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
}

interface Agrupado extends CantidadYTalles {
    nombre: string;
    idLineaTalle: number | null;
}

function agrupar(contenido: Contenido): Map<string, Agrupado> {
    const mapa = new Map<string, Agrupado>();
    for (const p of contenido.productos) {
        const clave = `P|${p.tipoItem}|${p.idProducto}`;
        const previo = mapa.get(clave);
        if (!previo) {
            mapa.set(clave, { nombre: p.nombre, idLineaTalle: p.idLineaTalle, cantidad: p.cantidad, talles: [...p.talles] });
        } else {
            // Mismo producto en mas de una linea: se suma cantidad y cada talle antes de comparar.
            previo.cantidad += p.cantidad;
            previo.talles = previo.talles.map((v, i) => v + (p.talles[i] ?? 0));
        }
    }
    for (const s of contenido.servicios) {
        const clave = `S|${s.idServicio}`;
        const previo = mapa.get(clave);
        if (!previo) mapa.set(clave, { nombre: s.nombre, idLineaTalle: null, cantidad: s.cantidad, talles: [] });
        else previo.cantidad += s.cantidad;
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

    if (agregados.length === 0 && quitados.length === 0 && cambiados.length === 0) return null;
    return { agregados, quitados, cambiados };
}

/**
 * Convierte el contenido de una venta (payload que llega del front o venta cargada de la base:
 * ambos tienen la forma ProductosVenta/ServiciosVenta de models/Venta.ts) al formato comparable.
 * Tipo estructural a proposito: este modulo no importa nada de la base ni de ventasRepository.
 */
export function ContenidoDeVenta(venta: { productos?: any[]; servicios?: any[] }): Contenido {
    const productos: LineaProducto[] = (venta.productos ?? []).map(p => ({
        // Igual que InsertProductoVenta: solo PRESUPUESTO se guarda como tal, todo lo demas es CATALOGO.
        tipoItem: p.tipoItem === 'PRESUPUESTO' ? 'PRESUPUESTO' : 'CATALOGO',
        idProducto: Number(p.idProducto),
        nombre: p.nomProducto ?? p.descripcion ?? '',
        idLineaTalle: p.idLineaTalle ?? null,
        cantidad: Number(p.cantidad) || 0,
        // `|| 0` y no `?? 0`: ObtenerProductosVenta hace parseInt de t1..t10 y un NULL de la base llega como NaN.
        talles: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => Number(p[`t${i}`]) || 0),
    }));
    const servicios: LineaServicio[] = (venta.servicios ?? []).map(s => ({
        idServicio: Number(s.idServicio),
        nombre: s.nomServicio ?? '',
        cantidad: Number(s.cantidad ?? 0),
    }));
    return { productos, servicios };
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
