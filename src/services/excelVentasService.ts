import ExcelJS from 'exceljs';

export async function crearExcelVentas(res1: any[], res2: any[], res3: any[], res4: any[]) {
  const workbook = new ExcelJS.Workbook();

  // =========================
  // HOJA 1: ACUMULADO
  // =========================
  const sheet1 = workbook.addWorksheet('Acumulado');

  sheet1.columns = [
    { header: 'Método de pago', key: 'metodo_pago', width: 25 },
    { header: 'Total acumulado', key: 'total_acumulado', width: 20 }
  ];

  res1.forEach(r => {
    sheet1.addRow({
      metodo_pago: r.metodo_pago,
      total_acumulado: Number(r.total_acumulado)
    });
  });

  sheet1.autoFilter = {
    from: 'A1',
    to: 'B1'
  };

  // Guardar última fila con datos (ANTES del total)
  const lastDataRow = sheet1.rowCount;

  // Crear fila total
  const totalRowIndex = lastDataRow + 1;

  // Texto
  sheet1.getCell(`A${totalRowIndex}`).value = 'TOTAL';

  // Fórmula correcta (sin incluirse a sí misma). Si no hay filas de datos
  // (ej. la venta filtrada no tiene ningún registro en ventas_pagos - queda
  // afuera del INNER JOIN de ObtenerReporteAcumulado), lastDataRow=1 y la fila
  // TOTAL cae en la fila 2: SUM(B2:B1) se normaliza a B1:B2, incluyéndose a sí
  // misma -> referencia circular en Excel. En ese caso ponemos 0 directo, no
  // hace falta fórmula para sumar nada.
  sheet1.getCell(`B${totalRowIndex}`).value = res1.length > 0
    ? { formula: `SUM(B2:B${lastDataRow})` }
    : 0;

  // Estilo
  sheet1.getRow(totalRowIndex).font = { bold: true };
  sheet1.getCell(`B${totalRowIndex}`).numFmt = '$ #,##0.00';

  // =========================
  // HOJA 2: VENTAS
  // =========================
  const sheet2 = workbook.addWorksheet('Ventas');

  sheet2.columns = [
    { header: 'Proceso', key: 'proceso', width: 15 },
    { header: 'N° Proceso', key: 'nroProceso', width: 15 },
    { header: 'Canal de venta', key: 'punto_venta', width: 20 },
    { header: 'Fecha / Hora', key: 'fecha_hora', width: 20 },
    { header: 'Cliente', key: 'cliente', width: 30 },
    { header: 'Venta', key: 'venta', width: 15 },
    { header: 'Servicio', key: 'servicio', width: 15 },
    { header: 'Descuento $', key: 'des', width: 15 },
    { header: 'Ajuste $', key: 'ajuste', width: 15 },
    { header: 'Adelanto aplicado $', key: 'adelanto', width: 18 },
    { header: 'Cobrado', key: 'cobrado', width: 15 },
    { header: 'IVA 21%', key: 'iva21', width: 15 },
    { header: 'Cobrado Neto', key: 'cobradoNeto', width: 15 },
    { header: 'Descuento %', key: 'descuento', width: 15 },
    { header: 'Comprobante', key: 'comprobante', width: 20 },
    { header: 'N° Comprobante', key: 'nro_comprobante', width: 20 },
    { header: 'Métodos de pago', key: 'metodos', width: 40 },
    { header: 'Montos de pago', key: 'montos', width: 40 },
    { header: 'Cant. prendas', key: 'cantidad_prendas', width: 15 },
    { header: 'Cant. servicios', key: 'cantidad_servicios', width: 15 },
    { header: 'Facturante', key: 'facturante', width: 25 },
    { header: 'Sin cargo $', key: 'sin_cargo', width: 15 }
  ];

  res2.forEach(r => {
    // ESC / Obsequio y sus devoluciones (procesos 8-11, dic-2026): son solo informativas. Venta, Cobrado, etc. quedan
    // en 0 (no son venta ni cobro) y el importe va en "Sin cargo $" (+ salida, - devolución). Las cantidades también
    // en 0, para no inflar lo vendido: el detalle de prendas está en el Excel propio de entregas sin cargo / obsequios.
    const esSinCargo = [8, 9, 10, 11].includes(Number(r.idProceso));
    const cobrado = esSinCargo ? 0 : Number(r.cobrado);
    const iva21 = esSinCargo ? 0 : Number(r.iva21);

    sheet2.addRow({
      ...r,
      cobrado,
      venta: esSinCargo ? 0 : Number(r.venta),
      servicio: esSinCargo ? 0 : Number(r.servicio),
      des: esSinCargo ? 0 : Number(r.des),
      ajuste: esSinCargo ? 0 : Number(r.ajuste),
      adelanto: esSinCargo ? 0 : Number(r.adelanto ?? 0),
      iva21,
      cobradoNeto: cobrado - iva21,
      montos: esSinCargo ? '' : formatearMontosPago(r.montos, Number(r.idProceso) === 3),
      metodos: esSinCargo ? '' : r.metodos,
      cantidad_prendas: esSinCargo ? 0 : Number(r.cantidad_prendas),
      // Number(null) = 0, igual que cantidad_prendas: una venta sin servicios sale del
      // LEFT JOIN con NULL y se muestra 0, no vacío. Comportamiento heredado a propósito.
      cantidad_servicios: esSinCargo ? 0 : Number(r.cantidad_servicios),
      sin_cargo: Number(r.sin_cargo ?? 0)
    });
  });

  // 22 columnas (A..V) desde que se agregó "Sin cargo $" (antes 21, A..U). Si se suma otra columna
  // arriba hay que correr este rango: ExcelJS no valida que coincida con sheet2.columns,
  // simplemente deja la columna nueva afuera del filtro sin tirar error.
  sheet2.autoFilter = {
    from: 'A1',
    to: 'V1'
  };


  // =========================
  // HOJA 3: DETALLE
  // =========================
  const sheet3 = workbook.addWorksheet('Detalle');

  sheet3.columns = [
    { header: 'Proceso', key: 'proceso', width: 15 },
    { header: 'Fecha / Hora', key: 'fecha_hora', width: 20 },
    { header: 'Canal de venta', key: 'punto_venta', width: 20 },
    { header: 'Cliente', key: 'cliente', width: 30 },
    { header: 'Facturante', key: 'facturante', width: 25 },
    { header: 'Remito', key: 'remito', width: 20 },
    { header: 'Comprobante', key: 'comprobante', width: 20 },
    { header: 'Producto', key: 'producto', width: 20 },
    { header: 'Tipo', key: 'tipo', width: 20 },
    { header: 'Género', key: 'genero', width: 15 },
    { header: 'Código', key: 'codigo', width: 15 },
    { header: 'Artículo', key: 'articulo', width: 25 },
    { header: 'Material', key: 'material', width: 20 },
    { header: 'Color', key: 'color', width: 15 },

    { header: 'XS', key: 'XS', width: 8 },
    { header: 'S', key: 'S', width: 8 },
    { header: 'M', key: 'M', width: 8 },
    { header: 'L', key: 'L', width: 8 },
    { header: 'XL', key: 'XL', width: 8 },
    { header: 'XXL', key: 'XXL', width: 8 },
    { header: '3XL', key: '3XL', width: 8 },
    { header: '4XL', key: '4XL', width: 8 },
    { header: '5XL', key: '5XL', width: 8 },
    { header: '6XL', key: '6XL', width: 8 },

    { header: 'Total', key: 'total', width: 10 }
  ];

  res3.forEach(r => {
    sheet3.addRow({
      ...r,
      XS: r.XS ?? 0,
      S: r.S ?? 0,
      M: r.M ?? 0,
      L: r.L ?? 0,
      XL: r.XL ?? 0,
      XXL: r.XXL ?? 0,
      '3XL': r['3XL'] ?? 0,
      '4XL': r['4XL'] ?? 0,
      '5XL': r['5XL'] ?? 0,
      '6XL': r['6XL'] ?? 0,
      total: Number(r.total)
    });
  });

  sheet3.autoFilter = {
    from: 'A1',
    to: 'Y1'
  };


  // =========================
  // HOJA 4: SERVICIOS
  // =========================
  // Agrupado por servicio, no por venta: es la hoja que responde "cuántas unidades netas
  // de cada servicio se facturaron en el período". La columna "Cant. servicios" de la
  // hoja Ventas responde otra pregunta (qué había en esa venta puntual) y su total no es
  // comparable, porque mezcla servicios con unidades distintas.
  const sheet4 = workbook.addWorksheet('Servicios');

  sheet4.columns = [
    { header: 'Código', key: 'codigo', width: 15 },
    { header: 'Servicio', key: 'descripcion', width: 40 },
    { header: 'Cant. neta', key: 'cantidad_neta', width: 15 },
    { header: 'Importe neto', key: 'importe_neto', width: 20 }
  ];

  res4.forEach(r => {
    sheet4.addRow({
      codigo: r.codigo,
      descripcion: r.descripcion,
      cantidad_neta: Number(r.cantidad_neta),
      importe_neto: Number(r.importe_neto)
    });
  });

  sheet4.autoFilter = {
    from: 'A1',
    to: 'D1'
  };

  // Fila TOTAL con el mismo guard de referencia circular que la hoja Acumulado: sin
  // filas de datos, lastDataRow=1 y SUM(C2:C1) se normaliza a C1:C2, incluyéndose a sí
  // misma. Ver comentario extendido en la hoja 1.
  const lastDataRowServicios = sheet4.rowCount;
  const totalRowServicios = lastDataRowServicios + 1;

  sheet4.getCell(`A${totalRowServicios}`).value = 'TOTAL';

  sheet4.getCell(`C${totalRowServicios}`).value = res4.length > 0
    ? { formula: `SUM(C2:C${lastDataRowServicios})` }
    : 0;

  sheet4.getCell(`D${totalRowServicios}`).value = res4.length > 0
    ? { formula: `SUM(D2:D${lastDataRowServicios})` }
    : 0;

  sheet4.getRow(totalRowServicios).font = { bold: true };
  sheet4.getCell(`D${totalRowServicios}`).numFmt = '$ #,##0.00';


  // =========================
  // ESTILO GENERAL
  // =========================
  [sheet1, sheet2, sheet3, sheet4].forEach(sheet => {
    const headerRow = sheet.getRow(1);

    headerRow.eachCell(cell => {
      cell.font = { bold: true };

      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFDDEBF7' }
      };

      cell.border = {
        top: { style: 'thin' },
        left: { style: 'thin' },
        bottom: { style: 'thin' },
        right: { style: 'thin' }
      };

      cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });

    sheet.views = [{ state: 'frozen', ySplit: 1 }];
  });


  // Auto width
  autoFitColumns(sheet1);
  autoFitColumns(sheet2);
  autoFitColumns(sheet3);
  autoFitColumns(sheet4);

  // Formato talles
  aplicarFormatoTalles(sheet3);
  sheet3.getColumn('total').numFmt = '#,##0';

  //Formato pesos ARG
  sheet1.getColumn('total_acumulado').numFmt = '$ #,##0.00';
  sheet2.getColumn('venta').numFmt = '$ #,##0.00';
  sheet2.getColumn('servicio').numFmt = '$ #,##0.00';
  sheet2.getColumn('des').numFmt = '$ #,##0.00';
  sheet2.getColumn('ajuste').numFmt = '$ #,##0.00';
  sheet2.getColumn('adelanto').numFmt = '$ #,##0.00';
  sheet2.getColumn('iva21').numFmt = '$ #,##0.00';
  sheet2.getColumn('cobrado').numFmt = '$ #,##0.00';
  sheet2.getColumn('cobradoNeto').numFmt = '$ #,##0.00';
  sheet2.getColumn('sin_cargo').numFmt = '$ #,##0.00;-$ #,##0.00';
  sheet4.getColumn('importe_neto').numFmt = '$ #,##0.00';
  // Entero con signo: una NC puede dejar la cantidad neta en negativo si en el período
  // se acreditó más de lo que se facturó (ej. NC de un servicio vendido el mes anterior).
  sheet4.getColumn('cantidad_neta').numFmt = '#,##0;-#,##0';

  // =========================
  // EXPORTAR
  // =========================
  const buffer = await workbook.xlsx.writeBuffer();
  return buffer;
}


function autoFitColumns(sheet: ExcelJS.Worksheet) {
  sheet.columns.forEach(column => {
    let maxLength = 10;

    column.eachCell?.({ includeEmpty: true }, cell => {
      const value = cell.value ? cell.value.toString() : '';
      maxLength = Math.max(maxLength, value.length);
    });

    column.width = maxLength + 2;
  });
}
// Arma el texto de "Montos de pago" con el mismo estilo moneda que la columna
// Cobrado ('$ #,##0.00'), solo el número - el método ya está en la columna
// "Métodos de pago" aparte, no hace falta repetirlo acá. montos viene de un
// GROUP_CONCAT alineado por posición con metodos (mismo ORDER BY mp.nombre en
// ambos), separado por ';'.
// Para Notas de Crédito (esNotaCredito=true) cada monto individual se invierte:
// ventas_pagos.monto se guarda siempre positivo, el signo negativo de la NC
// se aplica acá (mismo criterio que ya usa "Cobrado" e "IVA 21%" en la query).
function formatearMontosPago(montos: string | null, esNotaCredito: boolean): string {
  if (!montos) return '';

  return montos
    .split(';')
    .map(m => {
      const monto = Number(m) * (esNotaCredito ? -1 : 1);
      // es-AR: coincide con cómo Excel renderiza el numFmt '$ #,##0.00' de la
      // columna Cobrado en una máquina con configuración regional argentina
      // (separador de miles '.', decimal ',').
      const montoFormateado = monto.toLocaleString('es-AR', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });

      return `$ ${montoFormateado}`;
    })
    .join('; ');
}

function aplicarFormatoTalles(sheet: ExcelJS.Worksheet) {
  const headers = sheet.getRow(1);

  headers.eachCell((cell, colIndex) => {
    const header = cell.value?.toString();

    const talles = ['XS','S','M','L','XL','XXL','3XL','4XL','5XL','6XL'];

    if (talles.includes(header || '')) {
      sheet.getColumn(colIndex).eachCell((c, rowIndex) => {
        if (rowIndex === 1) return;

        c.numFmt = '#,##0;-#,##0;"–"';
        c.alignment = { horizontal: 'center' };
      });
    }
  });
}