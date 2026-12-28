import { Cliente } from "./Cliente";
import { FacturaVenta } from "./FacturaVenta";
import { Color, TallesProducto } from "./Producto";

  
  export class Venta{
    id?:number;
    idCaja?:number;
    idProceso?:number;
    nroProceso?:number;
    proceso?:string;
    idPunto?:number;
    punto?:string;
    fecha?:Date;
    hora?:string;
    // Fecha de entrega prometida al cliente. Opcional, solo tiene sentido para
    // Presupuesto/Pedido/Nota de Empaque. Ver migración
    // 20260725120000_add_fecha_entrega_ventas.
    fechaEntrega?:Date;
    // Vencimiento del comprobante: fecha emisión + diasVencimiento del cliente
    // al momento de emitir. Calculado y persistido en el backend (no editable
    // desde el front), solo para Factura/Cotización - undefined para el resto
    // de los procesos (Presupuesto/Pedido/Nota de Empaque/NC/ND). Ver
    // esProcesoDeCierre en ventaEstados.ts y migración
    // 20260912120000_add_vencimiento_clientes_ventas.
    fechaVencimiento?:Date;
    // idCliente?:number;
    // cliente?:string;
    // clienteRazonSocial?:string;
    // condCliente?:string;
    cliente?:Cliente;
    idListaPrecio?:number;
    listaPrecio?:string;
    idEmpresa?:number;
    empresa?:string;
    idTipoComprobante?:number;
    tipoComprobante?:string;
    idTipoDescuento?:number;
    tipoDescuento?:string;
    descuento?:number;
    codPromocion?:string;
    redondeo?:number;
    total?:number;
    productos?:ProductosVenta[];
    servicios?:ServiciosVenta[];
    pagos?:PagosVenta[];
    factura?:FacturaVenta;
    notas?:NotaCreditoVenta[];
    // Solo Nota de Empaque (oct-2026): facturas de adelanto vinculadas (ver ventasAdelantos.ts).
    // En el payload de Agregar/Modificar de una NE alcanza con `idFactura` por elemento; si
    // el campo no viene (cliente viejo) los vínculos existentes no se tocan.
    adelantos?:AdelantoVenta[];
    // Cantidades ya acreditadas por NC FISCALES previas sobre esta venta (sep-2026,
    // devoluciones parciales sucesivas) - ver ObtenerCantidadesAcreditadas.
    cantidadesAcreditadas?: CantidadesAcreditadas;
    // Análogo a cantidadesAcreditadas pero para NC INTERNAS (X) - bucket
    // independiente, no resta contra el anterior (sep-2026, misma mecánica de
    // devoluciones parciales sucesivas aplicada a ventas que solo pueden emitir NC
    // interna, ej. Cotización). Ver ObtenerCantidadesAcreditadasInterna.
    cantidadesAcreditadasInterna?: CantidadesAcreditadas;

    nroRelacionado?:number;
    tipoRelacionado?:string;
    // Usuario que dio de alta la venta (login de `usuarios`). Se persiste solo en
    // Agregar(), nunca en Modificar(): es "quién la creó", no "quién la tocó
    // último". Histórico anterior a esta columna queda NULL, sin backfill (no hay
    // forma honesta de reconstruirlo) - ver migración
    // <ts>_add_usuario_alta_ventas y HANDOFF-informes-administracion-R1.md §7.a.
    usuarioAlta?:string;
    // Auditoría de la Nota de Empaque (oct-2026, solo se completa para NE): quién/cuándo
    // aprobó la NE (se limpia al modificarla, vuelve a Pendiente) y quién/cuándo la
    // modificó por última vez. Ver migración 20261009120000_add_auditoria_nota_empaque_ventas.
    usuarioAprobacion?:string;
    fechaAprobacion?:Date;
    usuarioModificacion?:string;
    fechaModificacion?:Date;
    // Registro de diferencias de la NE contra su Pedido/Presupuesto de origen (dic-2026, solo NE):
    // flag y detalle (JSON) calculados en cada guardado. Ver migracion
    // 20261214120000_add_diferencias_origen_ventas y ventasDiferenciasOrigen.ts.
    modificadaRespectoOrigen?:boolean;
    diferenciasOrigen?:string;
    // Texto libre a nivel de venta (ej. motivo de una Nota de Crédito sin
    // productos: "Adelanto de producción"/"Saldo orden de compra"). Ver
    // migración 20260719120000_add_observacion_ventas.
    observacion?:string;
    // Motivo de una Entrega sin cargo (EMBAJADOR / EVENTO / OTRO, ver MotivoEntregaSinCargo en
    // ventaEstados.ts). Solo se completa en idProceso = ENTREGA_SIN_CARGO. Migración
    // 20261013220000_add_entrega_sin_cargo.
    motivoEntrega?:string;
    // Factura fiscal emitida SIN descontar stock (dic-2026, solo usuarios con permiso). Su NC tampoco devuelve
    // stock. Migración 20261216120000_add_sin_movimiento_stock y ventasSinStock.ts.
    sinMovimientoStock?:boolean;
    estado:string = "";
    impaga:number = 0;
    // Factura backfilleada por regularizacion de correlatividad ARCA (sep-2026, ver
    // migracion 20260922120000_add_regularizacionarca_ventas) - gatea en
    // RegistrarMovimientoNotaCredito() que su NC no genere saldo a favor, y en el front
    // pinta el aviso en listado-ventas.
    regularizacionArca:boolean = false;
    entregado:number = 0;
    deuda:number = 0;
    ajuste:number = 0;
}

  export class ProductosVenta{
    idVenta?:number;
    idProducto? : number;
    // Origen de idProducto: 'CATALOGO' -> tabla productos, 'PRESUPUESTO' ->
    // productos_presupuesto. Ver TipoItemVenta en ventaEstados.ts y la migración
    // 20260801120000_add_tipoitem_ventas_productos. Un ítem PRESUPUESTO no mueve
    // stock, no tiene talles/color y no entra en el descuento general.
    tipoItem?: string;
    // Snapshot del nombre al momento de la venta, solo para ítems no catalogados.
    // Congela lo que se imprimió en el comprobante aunque después renombren el ítem.
    descripcion?: string;
    codProducto?: string;
    nomProducto?: string;
    // Tope de descuento (%) del catálogo. NO se persiste en ventas_productos: se lee de
    // `productos` al armar la respuesta, para que el front pueda aplicar el descuento
    // general respetando el límite del ítem al facturar un Presupuesto/Pedido.
    topeDescuento?: number;
    color?:string;
    hexa?:string;
    cantidad?: number;
    idLineaTalle?:number;
    t1?: number;
    t2?: number;
    t3?: number;
    t4?: number;
    t5?: number;
    t6?: number;
    t7?: number;
    t8?: number;
    t9?: number;
    t10?: number;
    precio?:number;
    precioLista?: number;
    unitario?: number;
    total?: number;
    // Importe de descuento ($) realmente aplicado a esta línea al momento de la
    // venta (respeta el topeDescuento del producto en ese momento, que no se
    // persiste). Se guarda tal cual para que listado-ventas/vista-previa no
    // tengan que reconstruirlo después sin esa información. Ver migración
    // 20260707120000_add_importe_descuento_ventas_items.
    importeDescuento?: number;
    // Snapshot ponderado del costo al momento de facturar (B4-209, Fase 2). undefined/null
    // = sin costo (histórica, item no catalogado, o talle sin costo cargado en ese momento).
    // Nunca se recalcula contra el costo actual del maestro - ver ResolverCostoUnitarioLinea
    // en ventasRepository.ts.
    costoUnitario?: number;
    tallesSeleccionados:string = "";
    talles:TallesProducto[] = [];

    constructor(data?: any) {
      if (data) {
        this.idProducto = data.idProducto;
        this.tipoItem = data.tipoItem;
        this.descripcion = data.descripcion;
        this.codProducto = data.codProducto;
        this.topeDescuento = data.topeDescuento;
        this.cantidad = data.cantidad;
        this.idLineaTalle = data.idLineaTalle;
        this.color = data.color;
        this.hexa = data.hexa;
        this.t1 = data.t1;
        this.t2 = data.t2;
        this.t3 = data.t3;
        this.t4 = data.t4;
        this.t5 = data.t5;
        this.t6 = data.t6;
        this.t7 = data.t7;
        this.t8 = data.t8;
        this.t9 = data.t9;
        this.t10 = data.t10;
        this.precio = data.precio;
        this.precioLista = data.precioLista;
        this.unitario = data.unitario;
        this.nomProducto = data.nomProducto;
        this.total = data.total;
        this.importeDescuento = data.importeDescuento;
        this.costoUnitario = data.costoUnitario;
        this.tallesSeleccionados = data.tallesSeleccionados;
        this.talles = data.talles;
      }
    }
  }

  export class ServiciosVenta{
    idVenta?:number;
    idServicio? : number;
    codServicio?: string;
    nomServicio?: string;
    // Ver comentario equivalente en ProductosVenta.topeDescuento. Se lee de `servicios`.
    topeDescuento?: number;
    cantidad?: number;
    unitario?: number;
    // Precio de catálogo ancla (persistido como ventas_servicios.precioLista). Ver InsertServicioVenta.
    precio?: number;
    total?: number;
    // Ver comentario equivalente en ProductosVenta.importeDescuento.
    importeDescuento?: number;

    constructor(data?: any) {
      if (data) {
        this.idServicio = data.idServicio;
        this.precio = data.precio;
        this.codServicio = data.codServicio;
        this.topeDescuento = data.topeDescuento;
        this.cantidad = data.cantidad;
        this.unitario = data.unitario;
        this.nomServicio = data.nomServicio;
        this.total = data.total;
        this.importeDescuento = data.importeDescuento;
      }
    }
  }

  export class PagosVenta{
    id:number = 0;
    idVenta?:number;
    idMetodo? : number;
    metodo?: string;
    tipo?: string;
    monto?: number;
    idRecibo?:number;
    idVentaPago?: number;  // id del INSERT en ventas_pagos, usado para valores_acreditar
    cheque?: any;          // datos del cheque cuando tipo === 'CHEQUE'

    constructor(data?: any) {
      if (data) {
        this.idMetodo = data.idMetodo;
        this.monto = data.monto;
        this.idRecibo = data.idRecibo;
        this.metodo = data.metodo;
        this.tipo = data.tipo;
        this.cheque = data.cheque;
      }
    }
  }
  
  
  export class CantidadAcreditadaProducto{
    // Se agrupa por idProducto (no idLineaTalle: confirmado con datos reales que
    // idLineaTalle se repite entre líneas de DISTINTO color/idProducto dentro de
    // la misma venta - es un id de "tanda" del alta en el carrito, no un
    // identificador único por línea. Bug real detectado sep-2026: acreditar 1
    // color marcaba como acreditados los otros 2 colores del mismo producto).
    // tipoItem también entra en el agrupado porque idProducto es una FK
    // polimórfica (productos vs productos_presupuesto, ver ProductosVenta) y
    // los ids pueden repetirse entre esas dos tablas.
    idProducto:number = 0;
    tipoItem:string = "";
    cantidad:number = 0;
    t1:number = 0;
    t2:number = 0;
    t3:number = 0;
    t4:number = 0;
    t5:number = 0;
    t6:number = 0;
    t7:number = 0;
    t8:number = 0;
    t9:number = 0;
    t10:number = 0;
  }

  export class CantidadAcreditadaServicio{
    idServicio:number = 0;
    cantidad:number = 0;
  }

  /**
   * Cantidades ya acreditadas por NCs FISCALES previas sobre esta venta (NC_A/B/C -
   * ver TipoComprobante en objFacturar.ts), agrupadas por idProducto+tipoItem
   * (productos) e idServicio (servicios). Permite al front calcular el remanente
   * disponible al emitir una nueva NC fiscal (devoluciones parciales sucesivas,
   * sep-2026). NO incluye NC internas (X): esas no acreditan contra el
   * comprobante fiscal original, así que no restan saldo disponible. Ver
   * ObtenerCantidadesAcreditadas en ventasRepository.ts.
   */
  export class CantidadesAcreditadas{
    totalAcreditado:number = 0;
    productos:CantidadAcreditadaProducto[] = [];
    servicios:CantidadAcreditadaServicio[] = [];
  }


  // Factura fiscal "sin productos" (adelanto) vinculada, o candidata a vincularse, a una Nota de Empaque.
  export class AdelantoVenta{
    idFactura:number = 0;
    nroProceso?:number;
    fecha?:Date;
    motivo?:string;
    // Descripciones de las líneas de la factura de adelanto, unidas con " / ".
    detalle?:string;
    total:number = 0;
    neto:number = 0;
    iva:number = 0;
    idEmpresa?:number;
    empresa?:string;
    // Tipo de comprobante AFIP de la factura (1 = A, 6 = B, 11 = C).
    tipoFactura?:number;
    ptoVenta?:number;
    ticket?:number;
  }

  export class NotaCreditoVenta{
    idNotaVenta:number = 0;
    nroProceso:number = 0;
    total:number = 0;
    // Tipo de comprobante de la NC (3/8/13 = fiscal NC A/B/C, 100 = interna/X).
    // Ver TipoComprobante en el front (ObjFacturar.ts) - permite distinguir qué
    // tipo de NC ya se emitió sobre una venta, para bloquear solo la repetida
    // (ago-2026, ver ObtenerNotasVenta).
    idTipoComprobante:number = 0;
  }
  
  
  