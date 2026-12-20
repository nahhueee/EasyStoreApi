// Verificacion de la comparacion pura de ventasDiferenciasOrigen.ts (sin base, sin framework).
// Correr: node node_modules/ts-node/dist/bin.js src/data/ventasDiferenciasOrigen.test.ts
import assert from 'node:assert/strict';
import { CalcularDiferencias, ContenidoDeVenta, DecidirRegistroOrigen, Contenido, LineaProducto, LineaServicio } from './ventasDiferenciasOrigen';

const talles = (...v: number[]): number[] => [...v, ...Array(10 - v.length).fill(0)];
const prod = (idProducto: number, nombre: string, cantidad: number, t: number[], tipoItem = 'CATALOGO', idLineaTalle: number | null = 1, total = 0, importeDescuento = 0): LineaProducto =>
    ({ tipoItem, idProducto, nombre, idLineaTalle, cantidad, talles: t, total, importeDescuento });
const serv = (idServicio: number, nombre: string, cantidad: number, total = 0, importeDescuento = 0): LineaServicio => ({ idServicio, nombre, cantidad, total, importeDescuento });
const cont = (productos: LineaProducto[], servicios: LineaServicio[] = [], general = 0, tipo: number | null = null): Contenido =>
    ({ productos, servicios, descuentoGeneral: { valor: general, tipo: general > 0 ? tipo : null } });

const casos: Record<string, () => void> = {
    iguales: () => {
        const a = cont([prod(1, 'Chomba', 4, talles(2, 2)), prod(2, 'Gorra', 1, talles(1))]);
        const b = cont([prod(2, 'Gorra', 1, talles(1)), prod(1, 'Chomba', 4, talles(2, 2))]);
        assert.equal(CalcularDiferencias(a, b), null);
    },
    cantidad_distinta: () => {
        const r = CalcularDiferencias(cont([prod(1, 'Chomba', 4, talles(2, 2))]), cont([prod(1, 'Chomba', 6, talles(3, 3))]))!;
        assert.equal(r.cambiados.length, 1);
        assert.equal(r.cambiados[0].antes.cantidad, 4);
        assert.equal(r.cambiados[0].despues.cantidad, 6);
        assert.deepEqual(r.agregados, []);
        assert.deepEqual(r.quitados, []);
    },
    talle_distinto: () => {
        const r = CalcularDiferencias(cont([prod(1, 'Chomba', 4, talles(1, 3))]), cont([prod(1, 'Chomba', 4, talles(2, 2))]))!;
        assert.equal(r.cambiados.length, 1);
        assert.deepEqual(r.cambiados[0].antes.talles, talles(1, 3));
        assert.deepEqual(r.cambiados[0].despues.talles, talles(2, 2));
    },
    producto_agregado: () => {
        const r = CalcularDiferencias(cont([prod(1, 'Chomba', 4, talles(4))]), cont([prod(1, 'Chomba', 4, talles(4)), prod(2, 'Gorra', 1, talles(1))]))!;
        assert.deepEqual(r.agregados, ['Gorra']);
        assert.deepEqual(r.quitados, []);
    },
    producto_quitado: () => {
        const r = CalcularDiferencias(cont([prod(1, 'Chomba', 4, talles(4)), prod(2, 'Gorra', 1, talles(1))]), cont([prod(1, 'Chomba', 4, talles(4))]))!;
        assert.deepEqual(r.quitados, ['Gorra']);
        assert.deepEqual(r.agregados, []);
    },
    servicio_cambia_cantidad: () => {
        const r = CalcularDiferencias(cont([], [serv(9, 'Bordado', 1)]), cont([], [serv(9, 'Bordado', 3)]))!;
        assert.equal(r.cambiados.length, 1);
        assert.equal(r.cambiados[0].item, 'Bordado');
        assert.equal(r.cambiados[0].antes.cantidad, 1);
        assert.equal(r.cambiados[0].despues.cantidad, 3);
    },
    servicio_agregado_y_quitado: () => {
        const r = CalcularDiferencias(cont([], [serv(9, 'Bordado', 1)]), cont([], [serv(8, 'Estampado', 1)]))!;
        assert.deepEqual(r.agregados, ['Estampado']);
        assert.deepEqual(r.quitados, ['Bordado']);
    },
    mismo_producto_dos_lineas: () => {
        const origen = cont([prod(1, 'Chomba', 5, talles(3, 2))]);
        const actual = cont([prod(1, 'Chomba', 2, talles(1, 1)), prod(1, 'Chomba', 3, talles(2, 1))]);
        assert.equal(CalcularDiferencias(origen, actual), null);
    },
    ids_cruzados: () => {
        const r = CalcularDiferencias(
            cont([prod(7, 'Catalogo siete', 1, talles(1), 'CATALOGO')]),
            cont([prod(7, 'Presupuesto siete', 1, talles(1), 'PRESUPUESTO')]))!;
        assert.deepEqual(r.quitados, ['Catalogo siete']);
        assert.deepEqual(r.agregados, ['Presupuesto siete']);
    },
    precio_ignorado: () => {
        // LineaProducto/LineaServicio no tienen precio: no puede haber diferencia por precio.
        assert.equal(Object.keys(prod(1, 'x', 1, talles(1))).includes('precio'), false);
        assert.equal(Object.keys(serv(1, 'x', 1)).includes('precio'), false);
    },
    contenido_de_venta_mapea_productos_y_servicios: () => {
        const venta: any = {
            productos: [
                { idProducto: 5, nomProducto: 'Chomba', cantidad: 3, idLineaTalle: 2, t1: 1, t2: 2, precio: 999 },
                { idProducto: 6, tipoItem: 'PRESUPUESTO', descripcion: 'Bordado especial', nomProducto: undefined, cantidad: 1, t1: undefined },
            ],
            servicios: [{ idServicio: 9, nomServicio: 'Bordado', cantidad: 2 }],
        };
        const c = ContenidoDeVenta(venta);
        assert.deepEqual(c.productos[0], { tipoItem: 'CATALOGO', idProducto: 5, nombre: 'Chomba', idLineaTalle: 2, cantidad: 3, talles: talles(1, 2), total: 0, importeDescuento: 0 });
        assert.equal(c.productos[1].tipoItem, 'PRESUPUESTO');
        assert.equal(c.productos[1].nombre, 'Bordado especial');
        assert.equal(c.productos[1].idLineaTalle, null);
        assert.deepEqual(c.productos[1].talles, talles());
        assert.deepEqual(c.servicios, [{ idServicio: 9, nombre: 'Bordado', cantidad: 2, total: 0, importeDescuento: 0 }]);
    },
    contenido_de_venta_tolera_listas_ausentes: () => {
        assert.deepEqual(ContenidoDeVenta({} as any), { productos: [], servicios: [], descuentoGeneral: { valor: 0, tipo: null } });
    },
    decidir_sin_relacion_limpia: () => {
        const r = DecidirRegistroOrigen({ tipoRelacionado: undefined, nroRelacionado: undefined, origen: null, actual: cont([]) });
        assert.deepEqual(r, { accion: 'limpiar' });
    },
    decidir_otro_tipo_relacionado_limpia: () => {
        const r = DecidirRegistroOrigen({ tipoRelacionado: 'NOTA DE EMPAQUE', nroRelacionado: 3, origen: null, actual: cont([]) });
        assert.deepEqual(r, { accion: 'limpiar' });
    },
    decidir_origen_no_encontrado_omite: () => {
        const r = DecidirRegistroOrigen({ tipoRelacionado: 'PEDIDO', nroRelacionado: 5, origen: null, actual: cont([prod(1, 'Chomba', 1, talles(1))]) });
        assert.deepEqual(r, { accion: 'omitir' });
    },
    decidir_coincide_registra_cero: () => {
        const c = cont([prod(1, 'Chomba', 4, talles(2, 2))]);
        const r = DecidirRegistroOrigen({ tipoRelacionado: 'PEDIDO', nroRelacionado: 5, origen: { origen: { tipo: 'PEDIDO', nro: 5 }, contenido: c }, actual: c });
        assert.deepEqual(r, { accion: 'registrar', modificada: 0, diferencias: null });
    },
    decidir_difiere_registra_uno_con_detalle: () => {
        const origen = { origen: { tipo: 'PRESUPUESTO', nro: 9 }, contenido: cont([prod(1, 'Chomba', 4, talles(2, 2))]) };
        const r = DecidirRegistroOrigen({ tipoRelacionado: 'PRESUPUESTO', nroRelacionado: 9, origen, actual: cont([prod(1, 'Chomba', 6, talles(3, 3))]) });
        assert.equal(r.accion, 'registrar');
        assert.equal((r as any).modificada, 1);
        const detalle = JSON.parse((r as any).diferencias);
        assert.deepEqual(detalle.origen, { tipo: 'PRESUPUESTO', nro: 9 });
        assert.equal(detalle.cambiados.length, 1);
        assert.equal(detalle.cambiados[0].despues.cantidad, 6);
    },
    descuento_general_distinto: () => {
        const l = [prod(1, 'Chomba', 4, talles(4), 'CATALOGO', 1, 1000, 100)];
        const r = CalcularDiferencias(cont(l, [], 10, 1), cont(l, [], 5, 1))!;
        assert.deepEqual(r.descuentos!.general, { antes: { valor: 10, tipo: 1 }, despues: { valor: 5, tipo: 1 } });
        assert.deepEqual(r.descuentos!.items, []);
        assert.deepEqual(r.cambiados, []);
    },
    descuento_general_igual_no_es_diferencia: () => {
        // Con general en ambos lados los importes por item son ese general repartido: no se comparan.
        const o = [prod(1, 'Chomba', 4, talles(4), 'CATALOGO', 1, 1000, 100)];
        const a = [prod(1, 'Chomba', 4, talles(4), 'CATALOGO', 1, 1000, 101)];
        assert.equal(CalcularDiferencias(cont(o, [], 10, 1), cont(a, [], 10, 1)), null);
    },
    descuento_por_item_distinto: () => {
        const r = CalcularDiferencias(
            cont([prod(1, 'Chomba', 4, talles(4), 'CATALOGO', 1, 1000, 100)]),
            cont([prod(1, 'Chomba', 4, talles(4), 'CATALOGO', 1, 1000, 200)]))!;
        assert.deepEqual(r.descuentos!.items, [{ item: 'Chomba', antes: 10, despues: 20 }]);
        assert.equal(r.descuentos!.general, undefined);
    },
    descuento_por_item_en_servicio: () => {
        const r = CalcularDiferencias(cont([], [serv(9, 'Bordado', 1, 500, 0)]), cont([], [serv(9, 'Bordado', 1, 500, 50)]))!;
        assert.deepEqual(r.descuentos!.items, [{ item: 'Bordado', antes: 0, despues: 10 }]);
    },
    mismo_porcentaje_con_otra_cantidad_no_es_descuento: () => {
        // 4 unidades al 10% y 6 unidades al 10%: cambia la cantidad, no el descuento.
        const r = CalcularDiferencias(
            cont([prod(1, 'Chomba', 4, talles(4), 'CATALOGO', 1, 1000, 100)]),
            cont([prod(1, 'Chomba', 6, talles(6), 'CATALOGO', 1, 1500, 150)]))!;
        assert.equal(r.descuentos, undefined);
        assert.equal(r.cambiados.length, 1);
    },
    redondeo_de_centavos_no_es_diferencia: () => {
        const o = [prod(1, 'Gorra', 1, talles(1), 'CATALOGO', 1, 1001, 100)];   // 9,99 %
        const a = [prod(1, 'Gorra', 1, talles(1), 'CATALOGO', 1, 1001, 101)];   // 10,09 %
        assert.equal(CalcularDiferencias(cont(o), cont(a)), null);
    },
    descuento_pasa_de_item_a_general: () => {
        const l = [prod(1, 'Chomba', 4, talles(4), 'CATALOGO', 1, 1000, 100)];
        const r = CalcularDiferencias(cont(l), cont(l, [], 10, 1))!;
        assert.equal(r.descuentos!.general!.antes.valor, 0);
        assert.equal(r.descuentos!.general!.despues.valor, 10);
    },
    talles_nan_o_null_del_origen_cuentan_como_cero: () => {
        // ObtenerProductosVenta hace parseInt(row['t7']) y un talle NULL en la base da NaN: el Pedido
        // y la NE identicos salian como "modificada" (bug visto en test, dic-2026).
        const base = { idProducto: 1, nomProducto: 'CHB MICROSET', idLineaTalle: 4, cantidad: 5, t1: 0, t2: 0, t3: 5, t4: 0, t5: 0, t6: 0 };
        const origen = ContenidoDeVenta({ productos: [{ ...base, t7: NaN, t8: NaN, t9: null, t10: undefined }] });
        const actual = ContenidoDeVenta({ productos: [{ ...base, t7: 0, t8: 0, t9: 0, t10: 0 }] });
        assert.deepEqual(origen.productos[0].talles, [0, 0, 5, 0, 0, 0, 0, 0, 0, 0]);
        assert.equal(CalcularDiferencias(origen, actual), null);
    },
    contenido_de_venta_normaliza_tipo_item_como_el_guardado: () => {
        // InsertProductoVenta guarda PRESUPUESTO solo si viene exactamente asi; cualquier otro valor es CATALOGO.
        const c = ContenidoDeVenta({ productos: [
            { idProducto: 1, tipoItem: '', nomProducto: 'a', cantidad: 1 },
            { idProducto: 2, tipoItem: 'otro', nomProducto: 'b', cantidad: 1 },
            { idProducto: 3, tipoItem: 'PRESUPUESTO', nomProducto: 'c', cantidad: 1 },
        ] });
        assert.deepEqual(c.productos.map(p => p.tipoItem), ['CATALOGO', 'CATALOGO', 'PRESUPUESTO']);
    },
};

let fallos = 0;
for (const [nombre, fn] of Object.entries(casos)) {
    try { fn(); console.log('ok  ' + nombre); }
    catch (e: any) { fallos++; console.log('FAIL ' + nombre + ': ' + e.message.split('\n')[0]); }
}
if (fallos > 0) { console.log(fallos + ' caso(s) fallaron'); process.exit(1); }
console.log('OK');
