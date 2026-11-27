import ExcelJS from 'exceljs';
const moment = require('moment');

/**
 * Informe de pedidos pendientes de entrega (nov-2026). Un solo Excel con tres hojas:
 *  - "Pedidos": una fila por pedido, ordenado por fecha de entrega ascendente con un renglón en blanco
 *    entre fechas. Columna "Total" solo en la versión Administración (valorizada).
 *  - "Detalle": una fila por línea (prenda / no catalogado / servicio), talles en columnas t1..t10 (igual
 *    que el export de Pre-Facturación: la columna es la POSICIÓN dentro de la línea de talles del
 *    producto, por eso se agrega "Línea de talles" para saber qué talle es cada columna).
 *  - "Sin stock": pedidos que no se pueden entregar completos, con el talle y la cantidad que falta.
 * Producción y Administración comparten el mismo armado: cambia solo el Total.
 */

const TALLES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', '5XL', '6XL'];

function aFecha(valor: any): Date | null {
  return valor ? moment.utc(valor).startOf('day').toDate() : null;
}

function estiloEncabezado(sheet: ExcelJS.Worksheet) {
  sheet.getRow(1).eachCell(cell => {
    cell.font = { bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
    cell.border = {
      top: { style: 'thin' }, left: { style: 'thin' },
      bottom: { style: 'thin' }, right: { style: 'thin' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

export async function crearExcelPedidosPendientes(
  datos: { documentos: any[]; detalle: { productos: any[]; servicios: any[] }; sinStock: any[] },
  conTotales: boolean,
) {
  const { documentos, detalle, sinStock } = datos;
  const workbook = new ExcelJS.Workbook();

  const docPorId = new Map<number, any>();
  const ordenDoc = new Map<number, number>();
  documentos.forEach((d, i) => { docPorId.set(Number(d.idVenta), d); ordenDoc.set(Number(d.idVenta), i); });

  // =========================
  // HOJA 1: PEDIDOS
  // =========================
  const sheet1 = workbook.addWorksheet('Pedidos');
  const columnas1: Partial<ExcelJS.Column>[] = [
    { header: 'Fecha de entrega', key: 'fechaEntrega', width: 16 },
    { header: 'Fecha', key: 'fecha', width: 12 },
    { header: 'N° Pedido', key: 'nroProceso', width: 11 },
    { header: 'Cliente', key: 'cliente', width: 34 },
    { header: 'Cant. prendas', key: 'cantPrendas', width: 14 },
    { header: 'Cant. servicios', key: 'cantServicios', width: 15 },
  ];
  if (conTotales) columnas1.push({ header: 'Total', key: 'total', width: 16 });
  columnas1.push(
    { header: 'Sin stock', key: 'sinStock', width: 11 },
    { header: 'Observación', key: 'observacion', width: 40 },
  );
  sheet1.columns = columnas1;

  let entregaAnterior: string | null = null;
  documentos.forEach(r => {
    const entrega = r.fechaEntrega ? moment.utc(r.fechaEntrega).format('YYYY-MM-DD') : '';
    if (entregaAnterior !== null && entrega !== entregaAnterior) sheet1.addRow({}); // separador entre fechas
    entregaAnterior = entrega;

    const fila = sheet1.addRow({
      fechaEntrega: aFecha(r.fechaEntrega),
      fecha: aFecha(r.fecha),
      nroProceso: Number(r.nroProceso),
      cliente: r.cliente,
      cantPrendas: Number(r.cantidad_prendas) || 0,
      cantServicios: Number(r.cantidad_servicios) || 0,
      total: Number(r.total) || 0,
      sinStock: r.sinStock ? 'S' : 'N',
      observacion: r.observacion ?? '',
    });
    fila.getCell('fechaEntrega').numFmt = 'dd/mm/yyyy';
    fila.getCell('fecha').numFmt = 'dd/mm/yyyy';
    if (conTotales) fila.getCell('total').numFmt = '#,##0.00';
    fila.getCell('sinStock').alignment = { horizontal: 'center' };
  });

  // =========================
  // HOJA 2: DETALLE
  // =========================
  const sheet2 = workbook.addWorksheet('Detalle');
  sheet2.columns = [
    { header: 'Fecha de entrega', key: 'fechaEntrega', width: 16 },
    { header: 'Fecha', key: 'fecha', width: 12 },
    { header: 'N° Pedido', key: 'nroProceso', width: 11 },
    { header: 'Cliente', key: 'cliente', width: 34 },
    { header: 'Tipo de ítem', key: 'tipoItem', width: 15 },
    { header: 'Producto', key: 'producto', width: 20 },
    { header: 'Tipo', key: 'tipo', width: 20 },
    { header: 'Género', key: 'genero', width: 12 },
    { header: 'Código', key: 'codigo', width: 12 },
    { header: 'Artículo', key: 'articulo', width: 30 },
    { header: 'Material', key: 'material', width: 20 },
    { header: 'Color', key: 'color', width: 15 },
    ...TALLES.map(t => ({ header: t, key: t, width: 7 })),
    { header: 'Total', key: 'total', width: 9 },
    { header: 'Línea de talles', key: 'lineaTalle', width: 26 },
  ];

  const baseDoc = (d: any) => ({
    fechaEntrega: aFecha(d.fechaEntrega),
    fecha: aFecha(d.fecha),
    nroProceso: Number(d.nroProceso),
    cliente: d.cliente,
  });

  const lineas: { orden: number; tipoOrden: number; idLinea: number; datos: any }[] = [];

  detalle.productos.forEach(l => {
    const d = docPorId.get(Number(l.idVenta));
    if (!d) return;
    const talles: Record<string, number> = {};
    TALLES.forEach((t, i) => { talles[t] = Number(l[`t${i + 1}`]) || 0; });
    lineas.push({
      orden: ordenDoc.get(Number(l.idVenta))!, tipoOrden: 0, idLinea: Number(l.idLinea),
      datos: {
        ...baseDoc(d),
        tipoItem: l.tipoItem, producto: l.producto, tipo: l.tipo, genero: l.genero,
        codigo: l.codigo, articulo: l.articulo, material: l.material, color: l.color,
        ...talles,
        total: Number(l.cantidad) || 0,
        lineaTalle: l.lineaTalle ?? '',
      },
    });
  });

  detalle.servicios.forEach(l => {
    const d = docPorId.get(Number(l.idVenta));
    if (!d) return;
    const talles: Record<string, number | null> = {};
    TALLES.forEach(t => { talles[t] = null; }); // un servicio no tiene talles: vacío, no cero
    lineas.push({
      orden: ordenDoc.get(Number(l.idVenta))!, tipoOrden: 1, idLinea: Number(l.idLinea),
      datos: { ...baseDoc(d), tipoItem: 'Servicio', codigo: l.codigo, articulo: l.articulo, ...talles, total: Number(l.cantidad) || 0 },
    });
  });

  lineas.sort((a, b) => a.orden - b.orden || a.tipoOrden - b.tipoOrden || a.idLinea - b.idLinea);

  let ordenAnterior: number | null = null;
  lineas.forEach(l => {
    if (ordenAnterior !== null && l.orden !== ordenAnterior) sheet2.addRow({}); // separador entre pedidos
    ordenAnterior = l.orden;
    const fila = sheet2.addRow(l.datos);
    fila.getCell('fechaEntrega').numFmt = 'dd/mm/yyyy';
    fila.getCell('fecha').numFmt = 'dd/mm/yyyy';
  });

  TALLES.forEach(t => {
    sheet2.getColumn(t).eachCell((c, rowIndex) => {
      if (rowIndex === 1) return;
      c.numFmt = '#,##0;-#,##0;"–"';
      c.alignment = { horizontal: 'center' };
    });
  });

  // =========================
  // HOJA 3: SIN STOCK
  // =========================
  const sheet3 = workbook.addWorksheet('Sin stock');
  sheet3.columns = [
    { header: 'Fecha de entrega', key: 'fechaEntrega', width: 16 },
    { header: 'N° Pedido', key: 'nroProceso', width: 11 },
    { header: 'Cliente', key: 'cliente', width: 34 },
    { header: 'Código', key: 'codigo', width: 12 },
    { header: 'Artículo', key: 'articulo', width: 30 },
    { header: 'Color', key: 'color', width: 15 },
    { header: 'Talle', key: 'talle', width: 9 },
    { header: 'Pedido', key: 'pedido', width: 10 },
    { header: 'Disponible', key: 'disponible', width: 12 },
    { header: 'Falta', key: 'falta', width: 9 },
  ];

  if (sinStock.length === 0) {
    sheet3.addRow({ cliente: 'Ningún pedido pendiente supera el stock disponible.' });
  } else {
    let idAnterior: number | null = null;
    sinStock.forEach(r => {
      if (idAnterior !== null && r.idVenta !== idAnterior) sheet3.addRow({});
      idAnterior = r.idVenta;
      const fila = sheet3.addRow({ ...r, fechaEntrega: aFecha(r.fechaEntrega), nroProceso: Number(r.nroProceso) });
      fila.getCell('fechaEntrega').numFmt = 'dd/mm/yyyy';
      ['talle', 'pedido', 'disponible', 'falta'].forEach(k => { fila.getCell(k).alignment = { horizontal: 'center' }; });
    });
  }

  [sheet1, sheet2, sheet3].forEach(estiloEncabezado);

  return await workbook.xlsx.writeBuffer();
}
