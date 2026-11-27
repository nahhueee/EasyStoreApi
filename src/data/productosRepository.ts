import { ResultSetHeader } from 'mysql2';
import db from '../db';
import { Color, ExcelProducto, Genero, Material, Producto, Relacionado, SubtipoProducto, TablaProducto, TallesProducto, Temporada, TipoProducto } from '../models/Producto';
import { ProductoPresupuesto } from '../models/ProductoPresupuesto';
import { MiscRepo } from './miscRepository';
import { AppError } from '../logger/AppError';
import { CodigoError } from '../logger/CodigosError';
import { ESTADO_QUE_RESERVA_STOCK, RELACION_PROCESO, TipoItemVenta, TipoRelacionado } from '../models/ventaEstados';
import { logger } from '../logger/logger';

class ProductosRepository{

    //#region OBTENER
    async Obtener(filtros:any){
        const connection = await db.getConnection();
        
        try {
            const ejecutarPrimero =
                filtros.proceso === null ||
                filtros.proceso === 0 ||
                filtros.proceso === 1;

            const ejecutarSegundo =
                filtros.proceso === null ||
                filtros.proceso === 0 ||
                filtros.proceso === 3;

            const ejecutarTercero =
                filtros.proceso === null ||
                filtros.proceso === 0 ||
                filtros.proceso === 2;

            const productos: TablaProducto[] = [];

            // PRIMERA QUERY PRODUCTOS STOCK
            if (ejecutarPrimero) {

                let queryRegistros1 = await ObtenerQuery(filtros, false);
                const [rows1] = await connection.query(queryRegistros1);
                if (Array.isArray(rows1)) {
                    for (const row of rows1) productos.push(new TablaProducto(row));
                }
            }

            // SEGUNDA QUERY PEDIDOS APROB
            if (ejecutarSegundo) {

                let queryRegistros2 = await ObtenerQuery(filtros, true);
                const [rows2] = await connection.query(queryRegistros2);
               
                if (Array.isArray(rows2)) {
                    for (const row of rows2) productos.push(new TablaProducto(row));
                }
            }

            // TERCERA QUERY STOCK PROYECTADO
            if (ejecutarTercero) {

                let queryRegistros3 = await ObtenerQuery(filtros, false, true);
                const [rows3] = await connection.query(queryRegistros3);
               
                if (Array.isArray(rows3)) {
                    for (const row of rows3) productos.push(new TablaProducto(row));
                }
            }

            const pageSize = filtros.tamanioPagina ?? 10;
            const page = filtros.pagina ?? 1;
            const offset = (page - 1) * pageSize;

            return {
            total: productos.length,
            registros: productos.slice(offset, offset + pageSize)
            };

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    //Busca los productos segun lo que digite el usuario
    //en la ventana de nueva venta
    async BuscarProductos(filtro:string){
        const connection = await db.getConnection();

        try {
            let consulta = await ObtenerQuery({busqueda: filtro},false);
            const [rows] = await connection.query(consulta);

            const productos:Producto[] = [];
           
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];
                    let producto:Producto = new Producto();
                    producto = await this.CompletarObjeto(row);
                    productos.push(producto);
                }
            }

            return productos;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerUno(filtros:any){
        const connection = await db.getConnection();

        try {
            let consulta = await ObtenerQuery(filtros,false);
            const rows = await connection.query(consulta);

            if (Array.isArray(rows)) {
                let resultado:Producto = new Producto();

                const row = rows[0][0];
                resultado = await this.CompletarObjeto(row, true);
                return resultado;
            }

            return null;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ValidarCodigo(codigo){
        const connection = await db.getConnection();

        try {
           
            let consulta = "SELECT idProducto FROM talles_producto WHERE codigo_barra = ?";
            const rows = await connection.query(consulta, [codigo]);
            const resultado = rows[0][0];

            if(resultado){
                let consultaProducto = await ObtenerQuery({id: resultado.idProducto},false);
                const rowsProducto = await connection.query(consultaProducto);

                // Si el codigo pertenece a un producto dado de baja, ObtenerQuery no devuelve
                // filas (filtra fechaBaja IS NULL) y antes esto rompia con un 500 al intentar
                // leer row['id'] de undefined. Lo tratamos igual que "no encontrado".
                if (Array.isArray(rowsProducto) && rowsProducto[0]?.[0]) {
                    let resultado:Producto = new Producto();

                    const row = rowsProducto[0][0];
                    resultado = await this.CompletarObjeto(row, true);
                    return resultado;
                }
            }

            return null;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ObtenerParaExcel(filtros:any){
       const connection = await db.getConnection();
        
        try {
            const ejecutarPrimero =
                filtros.proceso === null ||
                filtros.proceso === 0 ||
                filtros.proceso === 1;

            const ejecutarSegundo =
                filtros.proceso === null ||
                filtros.proceso === 0 ||
                filtros.proceso === 3;

            const ejecutarTercero =
                filtros.proceso === null ||
                filtros.proceso === 0 ||
                filtros.proceso === 2;

            const productosTabla: TablaProducto[] = [];

            // PRIMERA QUERY PRODUCTOS STOCK
            if (ejecutarPrimero) {

                let queryRegistros1 = await ObtenerQuery(filtros, false);
                const [rows1] = await connection.query(queryRegistros1);
                
                if (Array.isArray(rows1)) {
                    for (const row of rows1) productosTabla.push(new TablaProducto(row));
                }
            }

            // SEGUNDA QUERY PEDIDOS APROB
            if (ejecutarSegundo) {

                let queryRegistros2 = await ObtenerQuery(filtros, true, false);
                const [rows2] = await connection.query(queryRegistros2);
               
                if (Array.isArray(rows2)) {
                    for (const row of rows2) productosTabla.push(new TablaProducto(row));
                }
            }

            // TERCERA QUERY STOCK PROYECTADO
            if (ejecutarTercero) {

                let queryRegistros3 = await ObtenerQuery(filtros, false, true);
                const [rows3] = await connection.query(queryRegistros3);
               
                if (Array.isArray(rows3)) {
                    for (const row of rows3) productosTabla.push(new TablaProducto(row));
                }
            }

            const productosExcel: ExcelProducto[] = [];
            productosTabla.forEach(element => {
                let tablaProducto: ExcelProducto = new ExcelProducto();
                tablaProducto.Codigo = element.codigo,
                tablaProducto.Nombre = element.nombre,
                tablaProducto.Proceso = element.proceso;
                tablaProducto.Material = element.material;
                tablaProducto.Genero = element.genero;
                tablaProducto.Color =element.color;
                tablaProducto.Producto =element.tipo;
                tablaProducto.Tipo = element.subtipo;

                //const factor = tablaProducto.Proceso === "PEDIDOS APROBADOS" ? -1 : 1;
                tablaProducto.XS   = element.t1;
                tablaProducto.S    = element.t2;
                tablaProducto.M    = element.t3;
                tablaProducto.L    = element.t4;
                tablaProducto.XL   = element.t5;
                tablaProducto.XXL  = element.t6;
                tablaProducto['3XL'] = element.t7;
                tablaProducto['4XL'] = element.t8;
                tablaProducto['5XL'] = element.t9;
                tablaProducto['6XL'] = element.t10;

                // tablaProducto.XS   = element.t1 * factor;
                // tablaProducto.S    = element.t2 * factor;
                // tablaProducto.M    = element.t3 * factor;
                // tablaProducto.L    = element.t4 * factor;
                // tablaProducto.XL   = element.t5 * factor;
                // tablaProducto.XXL  = element.t6 * factor;
                // tablaProducto['3XL'] = element.t7* factor;
                // tablaProducto['4XL'] = element.t8* factor;
                // tablaProducto['5XL'] = element.t9* factor;
                // tablaProducto['6XL'] = element.t10* factor;

                const columnas = ['t1','t2','t3','t4','t5','t6','t7','t8','t9','t10'];
                tablaProducto.Total = columnas.reduce((acc, col) => acc + parseInt(element[col] || '0'), 0);

                productosExcel.push(tablaProducto);
            });
           
            return productosExcel;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }  
    }

    async CompletarObjeto(row, unico:boolean =false){
        let producto:Producto = new Producto();
        producto.id = row['id'],
        producto.codigo = row['codigo'],
        producto.nombre = row['nombre'],
        producto.empresa = parseInt(row['empresa']),
        producto.cliente = row['idCliente'],
        producto.proceso = row['idProceso'];
        producto.moldeleria = row['moldeleria'];
        producto.imagen = row['imagen'];
        producto.topeDescuento = row['topeDescuento'];

        producto.tipo = new TipoProducto({
            id: row['idTipo'],
            descripcion: row['tipo']
        });
        producto.subtipo = new SubtipoProducto({
            id: row['idSubTipo'],
            descripcion: row['subtipo']
        })
        producto.genero = new Genero({
            id: row['idGenero'],
            descripcion: row['genero']
        })
        producto.temporada = new Temporada({
            id: row['idTemporada'],
            descripcion: row['temporada'],
            abreviatura: row['abrevTemporada']
        })
        producto.material = new Material({
            id: row['idMaterial'],
            descripcion: row['material']
        })
        producto.color = new Color({
            id: row['idColor'],
            descripcion: row['color'],
            hexa: row['hexa']
        })

        producto.talles = await this.ObtenerTallesProducto(producto.id);
        if(unico)
            producto.relacionados = await ObtenerRelacionados(producto.codigo!, producto.id);

        return producto;
    }

    async ObtenerProductosPresupuesto(filtros:any){
        const connection = await db.getConnection();
        
        try {
            //Obtengo la query segun los filtros
            let queryRegistros = await ObtenerQueryProdPresupuesto(filtros,false);
            let queryTotal = await ObtenerQueryProdPresupuesto(filtros,true);

            //Obtengo la lista de registros y el total
            const [rows] = await connection.query(queryRegistros);
            const resultado = await connection.query(queryTotal);

            return {total:resultado[0][0].total, registros:[rows][0]};

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async BuscarProductosPresupuesto(filtro:string){
        const connection = await db.getConnection();

        try {
            // Antes se reutilizaba ObtenerQueryProdPresupuesto (arma el listado paginado y no
            // tiene ningun WHERE), asi que la busqueda devolvia siempre todo el catalogo.
            // Consulta propia, parametrizada: por codigo o nombre, ignorando mayusculas.
            const texto = String(filtro ?? '').trim();
            if (texto === '') return [];

            const like = '%' + texto.replace(/[\\%_]/g, '\\$&') + '%';
            const [rows] = await connection.query(
                " SELECT id, codigo, nombre, sugerido FROM productos_presupuesto " +
                " WHERE codigo LIKE ? OR nombre LIKE ? " +
                " ORDER BY nombre ASC LIMIT 50",
                [like, like]
            );

            const productos:ProductoPresupuesto[] = [];
           
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];
                    let producto:ProductoPresupuesto = new ProductoPresupuesto();
                    producto.id = row['id'];
                    producto.codigo = row['codigo'];
                    producto.nombre = row['nombre'];
                    producto.sugerido = row['sugerido'];
                    
                    productos.push(producto);
                  }
            }

            return productos;

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    // Unidades reservadas por talle de un producto: suma de los documentos vigentes que reservan
    // stock (ver ESTADO_QUE_RESERVA_STOCK: hoy solo la Nota de Empaque Aprobada, sin
    // fechaBaja; el Pedido no reserva desde nov-2026). Fuente ÚNICA del cálculo de reservas - la usan el "disponible" que ve el front y
    // (próximas fases) la validación al aprobar una NE y al descontar stock. `executor` es una
    // conexión (idealmente la de la transacción, para que el cálculo corra dentro del mismo lock) o
    // el pool. `excluirVenta` deja afuera un documento puntual (ej. la NE que se está editando);
    // `soloVenta` hace lo contrario: cuenta únicamente lo que reserva ese documento.
    // Los ítems no catalogados (tipoItem != CATALOGO) no reservan: su idProducto no apunta a
    // `productos`, y podría coincidir con el id de una prenda real.
    async ObtenerReservadoPorTalle(
        executor: { query: (sql: string, params?: any[]) => Promise<any> },
        idProducto: number | string,
        talles: string[],
        excluirVenta?: number,
        soloVenta?: number
    ): Promise<Record<string, number>> {
        const reservado: Record<string, number> = {};
        talles.forEach(t => reservado[t] = 0);

        const reservantes = Object.entries(ESTADO_QUE_RESERVA_STOCK);
        const condicionesProceso = reservantes.map(() => '(v.idProceso = ? AND v.estado = ?)').join(' OR ');
        const params: any[] = [idProducto, TipoItemVenta.CATALOGO];
        reservantes.forEach(([idProceso, estado]) => params.push(Number(idProceso), estado));
        if (excluirVenta) params.push(excluirVenta);
        if (soloVenta) params.push(soloVenta);

        const [ventas]: any = await executor.query(
            `SELECT vp.t1, vp.t2, vp.t3, vp.t4, vp.t5, vp.t6, vp.t7, vp.t8, vp.t9, vp.t10
             FROM ventas_productos vp
             INNER JOIN ventas v ON vp.idVenta = v.id
             WHERE vp.idProducto = ? AND vp.tipoItem = ? AND v.fechaBaja IS NULL
               AND (${condicionesProceso})
               ${excluirVenta ? 'AND v.id <> ?' : ''}
               ${soloVenta ? 'AND v.id = ?' : ''}`,
            params
        );

        // tN = posición N dentro de la línea de talle (ver ActualizarInventario)
        for (const v of ventas) {
            for (let i = 0; i < talles.length; i++) {
                reservado[talles[i]] += Number(v[`t${i + 1}`] ?? 0);
            }
        }
        return reservado;
    }

    // Id de la Nota de Empaque desde la que sale una venta (nroRelacionado + tipoRelacionado), solo si
    // ese tipo de documento reserva stock. Un Pedido (no reserva, no cubre nada), un Presupuesto o una
    // venta sin relación devuelven undefined. Se resuelve por (idProceso, nroProceso), igual que ActualizarEstadoRelacionado.
    async ObtenerIdOrigenReserva(executor: { query: (sql: string, params?: any[]) => Promise<any> },
                                 nroRelacionado?: number, tipoRelacionado?: string): Promise<number | undefined> {
        if (!nroRelacionado) return undefined;
        const relacion = RELACION_PROCESO[tipoRelacionado as TipoRelacionado];
        if (!relacion || !ESTADO_QUE_RESERVA_STOCK[relacion.idProceso]) return undefined;
        const [rows]: any = await executor.query(
            'SELECT id FROM ventas WHERE nroProceso = ? AND idProceso = ?',
            [nroRelacionado, relacion.idProceso]
        );
        return rows?.[0]?.id;
    }

    // Valida que haya DISPONIBLE (stock físico - reservado por otros documentos) para los ítems de
    // un documento que va a reservar o consumir stock. Lo usan VentasRepo.Aprobar (la NE reserva al
    // aprobarse), AgregarBody/ModificarBody (antes de descontar stock en Factura, Cotización
    // finalizada y Entrega sin cargo) y el chequeo preventivo ValidarStockVenta.
    //
    // Opciones:
    //  - excluirVenta: el propio documento, para que no se descuente a sí mismo.
    //  - origenReserva: id de la NE desde la que se factura. Lo que ese documento YA reservó
    //    para el mismo talle no se vuelve a exigir contra el disponible (quedó garantizado cuando
    //    se aprobó la NE). Solo se valida
    //    el excedente: unidades que se facturan por encima de lo que reservaba el origen. Lo que sí
    //    sigue exigiendo siempre el stock FÍSICO es ActualizarInventario.
    //  - bloquear (default true): toma FOR UPDATE sobre talles_producto; en false es de solo
    //    lectura (chequeo preventivo del front).
    //
    // Con bloquear=true debe llamarse DENTRO de una transacción abierta (`connection`). Se bloquean
    // las filas de stock en orden fijo (producto, talle) para evitar deadlocks, y las reservas se
    // leen por el POOL (otra conexión, lectura fresca de lo ya confirmado) DESPUÉS de tomar los
    // locks: con REPEATABLE READ una lectura por `connection` podía usar un snapshot anterior al
    // lock y no ver una aprobación de NE confirmada mientras esperábamos. Es seguro porque aprobar
    // una NE y descontar stock toman el mismo lock de talle: o ya confirmó (se ve) o espera a que
    // terminemos. ObtenerLineaDeTalle ya toma una conexión extra del pool dentro de transacciones.
    // Los ítems no catalogados (tipoItem PRESUPUESTO) no reservan ni se validan.
    async ValidarDisponibleReservas(
        connection: any,
        detalles: any[],
        opts: { excluirVenta?: number, origenReserva?: number, bloquear?: boolean } = {}
    ): Promise<void> {
        const { excluirVenta, origenReserva, bloquear = true } = opts;

        // 1) requerido por (producto, talle)
        const requerido = new Map<string, { idProducto: number, talle: string, cant: number }>();
        for (const d of detalles) {
            if (d.tipoItem === TipoItemVenta.PRESUPUESTO || !d.idLineaTalle) continue;
            const linea = await MiscRepo.ObtenerLineaDeTalle(d.idLineaTalle);
            if (!linea) continue;
            linea.talles.forEach((talle: string, i: number) => {
                const cant = Number(d[`t${i + 1}`]) || 0;
                if (cant <= 0) return;
                const clave = `${d.idProducto}|${talle}`;
                const previo = requerido.get(clave);
                if (previo) previo.cant += cant;
                else requerido.set(clave, { idProducto: Number(d.idProducto), talle, cant });
            });
        }
        if (requerido.size === 0) return;

        // 2) locks de stock en orden fijo, y lectura del stock físico
        const claves = [...requerido.values()].sort((a, b) =>
            a.idProducto - b.idProducto || (a.talle < b.talle ? -1 : a.talle > b.talle ? 1 : 0));
        const stock = new Map<string, number>();
        for (const r of claves) {
            const [rows]: any = await connection.query(
                `SELECT cantidad FROM talles_producto WHERE idProducto = ? AND talle = ?${bloquear ? ' FOR UPDATE' : ''}`,
                [r.idProducto, r.talle]
            );
            stock.set(`${r.idProducto}|${r.talle}`, Number(rows[0]?.cantidad ?? 0));
        }

        // 3) reservas (de todos los documentos vigentes salvo `excluirVenta`) y lo que cubre el origen
        const reservas = new Map<number, { total: Record<string, number>, origen: Record<string, number> }>();
        const faltantes: string[] = [];
        for (const r of claves) {
            if (!reservas.has(r.idProducto)) {
                const [[lt]]: any = await connection.query(
                    'SELECT idLineaTalle FROM talles_producto WHERE idProducto = ? LIMIT 1', [r.idProducto]);
                const linea = await MiscRepo.ObtenerLineaDeTalle(lt.idLineaTalle);
                reservas.set(r.idProducto, {
                    total: await this.ObtenerReservadoPorTalle(db, r.idProducto, linea.talles, excluirVenta),
                    origen: origenReserva
                        ? await this.ObtenerReservadoPorTalle(db, r.idProducto, linea.talles, undefined, origenReserva)
                        : {}
                });
            }
            const { total, origen } = reservas.get(r.idProducto)!;
            const cubierto = origen[r.talle] ?? 0;
            const aCubrir = r.cant - cubierto;
            if (aCubrir <= 0) continue; // todo lo cubre la reserva del documento de origen

            const disponible = (stock.get(`${r.idProducto}|${r.talle}`) ?? 0) - (total[r.talle] ?? 0);
            if (disponible < aCubrir) {
                const [[prod]]: any = await connection.query('SELECT nombre FROM productos WHERE id = ?', [r.idProducto]);
                faltantes.push(`${prod?.nombre ?? 'Producto ' + r.idProducto} talle ${r.talle}: disponible ${Math.max(0, disponible)}, solicitado ${aCubrir}` +
                    (cubierto > 0 ? ` (además de ${cubierto} ya reservadas por el documento de origen)` : ''));
            }
        }

        if (faltantes.length > 0) {
            throw new AppError(
                CodigoError.STOCK_INSUFICIENTE,
                `No hay stock disponible (descontadas las reservas de notas de empaque aprobadas): ${faltantes.join('; ')}.`,
                409,
                { modulo: 'ProductosRepository', metodo: 'ValidarDisponibleReservas', excluirVenta, origenReserva, faltantes }
            );
        }
    }

    // Stock físico y disponible por talle. disponible = cantidad - reservado, y se muestra en 0 si
    // las reservas superan el stock (puede pasar si el stock físico baja después de aprobar una NE).
    // Descuenta todo lo que reserva (ver ObtenerReservadoPorTalle). Una NE ya facturada (estado
    // Facturada) o dada de baja deja de
    // reservar: el filtro de estado/fechaBaja evita contar dos veces unidades que ya descontaron
    // stock real (bug sep-2026, producto 827 / PLL LUCRECIA).
    async ObtenerStockDisponiblePorProducto(idProducto, excluirVenta?: number) {
        const tallesProducto = await this.ObtenerTallesProducto(idProducto);
        const lineaTalle = await MiscRepo.ObtenerLineaDeTalle(tallesProducto[0].idLineaTalle);

        const reservado = await this.ObtenerReservadoPorTalle(db, idProducto, lineaTalle.talles, excluirVenta);

        return tallesProducto.map(tp => {
            const cantReservada = reservado[tp.talle] ?? 0;
            return {
                ...tp,
                vendido: cantReservada, // nombre histórico, lo que usa el front hoy
                reservado: cantReservada,
                disponible: Math.max(0, tp.cantidad - cantReservada)
            };
        });
    }

    // Stock disponible por talle de VARIOS productos en una sola vuelta (informe de pedidos pendientes,
    // nov-2026): evita llamar ObtenerStockDisponiblePorProducto producto por producto. Mismo criterio de
    // reserva que ObtenerReservadoPorTalle (ESTADO_QUE_RESERVA_STOCK: hoy solo la NE Aprobada vigente).
    // Devuelve idProducto -> { lineaTalle ('XXP-XP-PE-...'), talles (en el orden de las columnas t1..tN),
    // disponible por nombre de talle (stock físico - reservado, nunca negativo) }.
    async ObtenerStockDisponibleLote(idsProducto: number[]) {
        const resultado = new Map<number, { lineaTalle: string; talles: string[]; disponible: Record<string, number> }>();
        if (!idsProducto.length) return resultado;

        const [stock]: any = await db.query(
            `SELECT tp.idProducto, tp.talle, tp.cantidad, lt.descripcion AS lineaTalle
             FROM talles_producto tp
             LEFT JOIN lineas_talle lt ON lt.id = tp.idLineaTalle
             WHERE tp.idProducto IN (?)`,
            [idsProducto]
        );

        const fisico = new Map<number, Record<string, number>>();
        for (const r of stock) {
            const id = Number(r.idProducto);
            if (!resultado.has(id)) {
                const linea: string = r.lineaTalle ?? '';
                resultado.set(id, { lineaTalle: linea, talles: linea ? linea.split('-') : [], disponible: {} });
                fisico.set(id, {});
            }
            fisico.get(id)![r.talle] = Number(r.cantidad) || 0;
        }

        const reservantes = Object.entries(ESTADO_QUE_RESERVA_STOCK);
        const condicionesProceso = reservantes.map(() => '(v.idProceso = ? AND v.estado = ?)').join(' OR ');
        const params: any[] = [TipoItemVenta.CATALOGO, idsProducto];
        reservantes.forEach(([idProceso, estado]) => params.push(Number(idProceso), estado));

        const [reservas]: any = await db.query(
            `SELECT vp.idProducto,
                    SUM(IFNULL(vp.t1, 0)) AS t1, SUM(IFNULL(vp.t2, 0)) AS t2, SUM(IFNULL(vp.t3, 0)) AS t3,
                    SUM(IFNULL(vp.t4, 0)) AS t4, SUM(IFNULL(vp.t5, 0)) AS t5, SUM(IFNULL(vp.t6, 0)) AS t6,
                    SUM(IFNULL(vp.t7, 0)) AS t7, SUM(IFNULL(vp.t8, 0)) AS t8, SUM(IFNULL(vp.t9, 0)) AS t9,
                    SUM(IFNULL(vp.t10, 0)) AS t10
             FROM ventas_productos vp
             INNER JOIN ventas v ON vp.idVenta = v.id
             WHERE vp.tipoItem = ? AND vp.idProducto IN (?) AND v.fechaBaja IS NULL
               AND (${condicionesProceso})
             GROUP BY vp.idProducto`,
            params
        );

        const reservado = new Map<number, Record<string, number>>();
        for (const r of reservas) {
            const info = resultado.get(Number(r.idProducto));
            if (!info) continue;
            const porTalle: Record<string, number> = {};
            info.talles.forEach((t, i) => { porTalle[t] = Number(r[`t${i + 1}`]) || 0; });
            reservado.set(Number(r.idProducto), porTalle);
        }

        for (const [id, info] of resultado) {
            for (const talle of info.talles) {
                const fis = fisico.get(id)?.[talle] ?? 0;
                const res = reservado.get(id)?.[talle] ?? 0;
                info.disponible[talle] = Math.max(0, fis - res);
            }
        }
        return resultado;
    }

    async ObtenerTallesProducto(idProducto:number):Promise<any>{
        const connection = await db.getConnection();
        try {
            const consulta = " SELECT tp.cantidad, tp.costo, tp.precio, tp.talle, tp.idLineaTalle, t.id idTalle " +
                            " FROM talles_producto tp " +
                            " INNER JOIN talles t ON tp.talle = t.descripcion AND  tp.idLineaTalle = t.idLineaTalle " +
                            " WHERE tp.idProducto = ? " +
                            " ORDER BY tp.ubicacion ASC";

            const [rows] = await connection.query(consulta,[idProducto]);
            const tallesProducto:TallesProducto[] = [];
            
            if (Array.isArray(rows)) {
                for (let i = 0; i < rows.length; i++) { 
                    const row = rows[i];
                    tallesProducto.push(new TallesProducto({
                        cantidad: row['cantidad'],
                        // NULL en la BD = talle sin costo cargado todavia. No usar parseInt
                        // (redondea centavos) ni caer a 0 (0 es "cuesta cero", no "sin cargar").
                        costo: row['costo'] != null ? parseFloat(row['costo']) : undefined,
                        precio: parseFloat(row['precio']),
                        talle: row['talle'],
                        ubicacion: row['ubicacion'],
                        idLineaTalle: row['idLineaTalle'],
                        idTalle: row['idTalle']
                    }));
                }
            }

            return tallesProducto;

        } catch (error) {
            throw error; 
        } finally{
            connection.release();
        }
        
    }
    //#endregion

    //#region ABM
    async Agregar(producto:Producto): Promise<string>{
        const connection = await db.getConnection();
        try {
            //Iniciamos una transaccion
            await connection.beginTransaction();

            //#region Insert Producto
            const consulta = `INSERT INTO productos(
                                codigo,nombre,empresa,idCliente,idProceso,idTipo,idSubtipo,
                                idGenero,idTemporada,idMaterial,idColor,moldeleria,topeDescuento)
                              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`;

            const parametros = [producto.codigo!.toUpperCase(),
                                producto.nombre!.toUpperCase(),
                                producto.empresa,
                                producto.cliente,
                                producto.proceso,
                                producto.tipo,
                                producto.subtipo,
                                producto.genero,
                                producto.temporada,
                                producto.material,
                                producto.color?.id,
                                producto.moldeleria,
                                producto.topeDescuento
                            ];
            
            const [resultado] = await connection.query<ResultSetHeader>(consulta, parametros);
            producto.id = resultado.insertId;
            //#endregion

            //Insertamos los talles del producto. Un color nuevo siempre arranca con stock 0,
            //sin importar lo que traiga el payload (el front puede heredar cantidad de otro color
            //ya cargado en pantalla, ver el mismo fix aplicado en Modificar() más abajo).
            //El stock real se carga después vía Órdenes de Ingreso.
            for (const element of  producto.talles!) {
                element.idProducto = producto.id;
                element.cantidad = 0;
                await InsertTalleProducto(connection, element);
            };

            //Mandamos la transaccion
            await connection.commit();
            return "OK";

        } catch (error:any) {
            //Si ocurre un error volvemos todo para atras
            await connection.rollback();

            //Si choco contra el UNIQUE de codigo_barra, devolvemos un mensaje entendible
            //en vez del error crudo de MySQL (ver MensajeSiCodigoBarraDuplicado mas abajo).
            const mensajeDuplicado = await MensajeSiCodigoBarraDuplicado(connection, error);
            if (mensajeDuplicado) return mensajeDuplicado;

            throw error;
        } finally{
            connection.release();
        }
    }

    async Modificar(producto:Producto): Promise<string>{
        const connection = await db.getConnection();

        try {
            //let existe = await ValidarExistencia(connection, producto, true);
            // if(existe)//Verificamos si ya existe un producto con el mismo codigo
            //     return "Ya existe un producto con el mismo código.";

            //Iniciamos una transaccion
            await connection.beginTransaction();

            //#region Insert Producto
            const consulta = `UPDATE productos SET
                                codigo = ?,
                                nombre = ?,
                                empresa = ?,
                                idTemporada = ?,
                                idCliente = ?,
                                idProceso = ?,
                                idTipo = ?,
                                idSubtipo = ?,
                                idGenero = ?,
                                moldeleria = ?,
                                topeDescuento = ?,
                                idMaterial = ?
                                WHERE id = ?`;

            const parametros = [producto.codigo!.toUpperCase(),
                                producto.nombre!.toUpperCase(),
                                producto.empresa,
                                producto.temporada,
                                producto.cliente,
                                producto.proceso,
                                producto.tipo,
                                producto.subtipo,
                                producto.genero,
                                producto.moldeleria,
                                producto.topeDescuento,
                                producto.material,
                                producto.id
                            ];
            
            await connection.query(consulta, parametros);
            //#endregion

            //Sincronizamos talles SIN borrar/reinsertar filas existentes.
            //La cantidad es propia de cada color/producto y se administra vía Órdenes de
            //Ingreso/Ventas, nunca desde esta pantalla. El patrón anterior (DELETE de todos
            //los talles + INSERT con la cantidad leída al principio de la transacción) dejaba
            //una ventana de carrera: si una recepción o venta sobre el mismo producto comiteaba
            //su UPDATE de stock entre nuestro SELECT y nuestro COMMIT, esta transacción volvía
            //a escribir el valor viejo y esa cantidad se perdía sin dejar rastro de error
            //(bug real detectado en producción, ago-2026, orden de ingreso #87 / producto #104).
            //Ahora: talles existentes se actualizan por UPDATE sin tocar `cantidad`; talles
            //nuevos se insertan en 0; talles deseleccionados se borran.
            const [rowsTallesActuales] = await connection.query(
                "SELECT talle FROM talles_producto WHERE idProducto = ?",
                [producto.id]
            );
            const tallesExistentes = new Set<string>();
            if (Array.isArray(rowsTallesActuales)) {
                for (const row of rowsTallesActuales as any[]) {
                    tallesExistentes.add(row.talle);
                }
            }

            const tallesNuevos = new Set<string>((producto.talles ?? []).map((t: any) => t.talle));

            for (const element of producto.talles!) {
                element.idProducto = producto.id;

                if (tallesExistentes.has(element.talle ?? '')) {
                    //Talle ya existe: actualizamos solo datos estructurales, NUNCA `cantidad`
                    // costo: COALESCE contra el valor actual, no un UPDATE ciego. element.costo
                    // llega undefined cuando el rol del usuario no ve costo (el front ni siquiera
                    // manda el campo) o cuando el campo se dejó en blanco a proposito - en ambos
                    // casos el costo cargado antes tiene que sobrevivir al guardado. Solo se
                    // pisa cuando el payload trae un valor explícito (incluido 0).
                    await connection.query(
                        `UPDATE talles_producto
                         SET idLineaTalle = ?, ubicacion = ?, precio = ?, codigo_barra = ?, costo = COALESCE(?, costo)
                         WHERE idProducto = ? AND talle = ?`,
                        [element.idLineaTalle, element.ubicacion, element.precio, element.codigoBarra, element.costo ?? null, producto.id, element.talle]
                    );
                } else {
                    //Talle nuevo (ej. se amplió la línea de talles): arranca en 0
                    element.cantidad = 0;
                    await InsertTalleProducto(connection, element);
                }
            };

            //Borramos los talles que el usuario deseleccionó en esta edición
            const tallesABorrar = [...tallesExistentes].filter(t => !tallesNuevos.has(t));
            if (tallesABorrar.length > 0) {
                await connection.query(
                    "DELETE FROM talles_producto WHERE idProducto = ? AND talle IN (?)",
                    [producto.id, tallesABorrar]
                );
            }

            //Borramos colores anteriores
            //await connection.query("DELETE FROM colores_producto WHERE idProducto = ?", [producto.id]);

            //Mandamos la transaccion
            await connection.commit();
            return "OK";

        } catch (error:any) {
            //Si ocurre un error volvemos todo para atras
            await connection.rollback();

            const mensajeDuplicado = await MensajeSiCodigoBarraDuplicado(connection, error);
            if (mensajeDuplicado) return mensajeDuplicado;

            throw error;
        } finally{
            connection.release();
        }
    }

   async Eliminar(id:string): Promise<string>{
        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();

            let consulta = " UPDATE productos " +
                           " SET fechaBaja = ? " +
                           " WHERE id = ?";

            await connection.query(consulta, [new Date(), id]);

            // Liberamos el codigo_barra de los talles del producto dado de baja:
            // GenerarCodigo() es deterministico (empresa+codigo+talle+color), asi que
            // si mas adelante se vuelve a cargar el mismo modelo/color/talle, el codigo
            // generado va a coincidir con el que quedo en este producto de baja. Sin
            // liberarlo, el UNIQUE de talles_producto.codigo_barra rechazaria el alta
            // nueva. La trazabilidad de ventas no depende del codigo_barra (usa
            // idProducto/idLineaTalle), asi que no se pierde nada ahi.
            await connection.query(
                " UPDATE talles_producto SET codigo_barra = NULL WHERE idProducto = ? ",
                [id]
            );

            await connection.commit();
            return "OK";

        } catch (error:any) {
            await connection.rollback();
            throw error;
        } finally{
            connection.release();
        }
    }

    async AniadirCantidad(data:any): Promise<string>{
        const connection = await db.getConnection();

        try {
            const consulta = `UPDATE productos SET
                              cantidad = ?
                              WHERE id = ?`;

            const parametros = [data.cant,data.idProducto];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ActualizarImagen(data:any): Promise<string>{
        const connection = await db.getConnection();
        try {
            const consulta = `UPDATE productos SET
                              imagen = ?
                              WHERE id = ?`;

            const parametros = [data.imagen, data.idProducto];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    //#region productos presupuesto
    async AgregarProductoPresupuesto(data:any): Promise<string>{
        const connection = await db.getConnection();

        try {
            let existe = await ValidarExistenciaProductoPresupuesto(connection, data, false);
            if(existe)//Verificamos si ya existe 
                return "Ya existe un producto con el mismo nombre.";
            
            const consulta = "INSERT INTO productos_presupuesto(codigo, nombre, sugerido) VALUES (?,?,?)";
            const parametros = [data.codigo.toUpperCase(), data.nombre.toUpperCase(), data.sugerido];
            
            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ModificarProductoPresupuesto(data:any): Promise<string>{
        const connection = await db.getConnection();
        
        try {
            let existe = await ValidarExistenciaProductoPresupuesto(connection, data, true);
            if(existe)//Verificamos si ya existe
                return "Ya existe un producto con el mismo nombre.";
            
            const consulta = `UPDATE productos_presupuesto SET 
            codigo = ?,
            nombre = ?,
            sugerido = ?
            WHERE id = ? `;

            const parametros = [data.codigo.toUpperCase(), data.nombre.toUpperCase(), data.sugerido, data.id];
            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async EliminarProductoPresupuesto(id:string): Promise<string>{
        const connection = await db.getConnection();
        
        try {
            await connection.query("DELETE FROM productos_presupuesto WHERE id = ?", [id]);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion

    //#endregion

    //#region ACTUALIZAR PRECIOS
    async ActualizarPrecioPorcentaje(data:any): Promise<string>{
        const connection = await db.getConnection();
        
        try {
            const consulta = " UPDATE productos " +
                             " SET " +
                             "     costo = ?, " +
                             "     precio = ?, " +
                             "     redondeo = ?, " +
                             "     porcentaje = ?, " +
                             "     tipoPrecio = '%' " +
                             " WHERE id = ?";

            const parametros = [data.costo,
                                data.precio,
                                data.redondeo,
                                data.porcentaje,
                                data.id];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }

    async ActualizarPrecioFijo(data:any): Promise<string>{
        const connection = await db.getConnection();
        
        try {
            const consulta = " UPDATE productos " +
                             " SET " +
                             "     costo = ?, " +
                             "     precio = ?, " +
                             "     tipoPrecio = '$' " +
                             " WHERE id = ?";

            const parametros = [data.costo,
                                data.precio,
                                data.id];

            await connection.query(consulta, parametros);
            return "OK";

        } catch (error:any) {
            throw error;
        } finally{
            connection.release();
        }
    }
    //#endregion


    async ActualizarInventario(connection, detalle, operacion, permitirNegativo: boolean = false):Promise<void>{
        try {
            const seleccionados = detalle.tallesSeleccionados.split(",").map(t => t.trim());
            const lineaTalle = await MiscRepo.ObtenerLineaDeTalle(detalle.idLineaTalle);

            for (const talle of seleccionados) {
                const index = lineaTalle.talles.indexOf(talle);
                if (index === -1) continue;

                const campoTx = `t${index + 1}`;
                const cantDescontar = Number(detalle[campoTx]) || 0;

                if (operacion === "-" && cantDescontar > 0) {
                    // Bloquea la fila y valida stock real antes de restar (mismo criterio de
                    // lock que stockRepository.AjustarStock). Sin esto, el UPDATE de abajo
                    // restaba a ciegas: dos ventas concurrentes sobre el mismo talle, o
                    // facturar un Pedido que reservó más de lo que hoy queda disponible
                    // (ver ObtenerStockDisponiblePorProducto), dejaban `cantidad` en
                    // negativo sin que nada lo impidiera - el único freno era client-side
                    // (ActualizarCantidad en addmod-ventas.component.ts), que no corre para
                    // el escaneo por código de barras ni contempla que el stock cambió
                    // entre que se armó la venta y se guardó. Caso real: producto 827 (sep-2026).
                    const [rowsStock]: any = await connection.query(
                        `SELECT cantidad FROM talles_producto WHERE talle = ? AND idProducto = ? FOR UPDATE`,
                        [talle, detalle.idProducto]
                    );
                    const cantidadActual = Number(rowsStock[0]?.cantidad ?? 0);
                    if (cantidadActual < cantDescontar) {
                        // F4.3 - HANDOFF blindaje facturacion y logs. `permitirNegativo` es SOLO
                        // para FacturacionService.Regularizar(): un comprobante con CAE real ya
                        // emitido en ARCA manda sobre el stock (decision de negocio, sec. 2 del
                        // handoff) - se deja pasar el UPDATE igual (puede dejar `cantidad` en
                        // negativo) pero se loguea para no perder rastro. Para cualquier otro
                        // caller (el default, false) sigue bloqueando como siempre.
                        if (permitirNegativo) {
                            logger.warn({
                                code: 'STOCK_NEGATIVO_REGULARIZACION',
                                message: `[stock negativo por regularizacion] idProducto=${detalle.idProducto} talle=${talle} disponible=${cantidadActual} solicitado=${cantDescontar}`,
                                context: { modulo: 'ProductosRepository', metodo: 'ActualizarInventario', idProducto: detalle.idProducto, talle, cantidadActual, cantDescontar }
                            });
                        } else {
                            throw new AppError(
                                CodigoError.STOCK_INSUFICIENTE,
                                `No hay stock suficiente en el talle ${talle} (disponible: ${cantidadActual}, solicitado: ${cantDescontar}).`,
                                409
                            );
                        }
                    }
                }

                const consulta = `UPDATE talles_producto SET cantidad = cantidad ${operacion} ? 
                                WHERE talle = ? AND idProducto = ?`;

                const parametros = [cantDescontar, talle, detalle.idProducto];
                await connection.query(consulta, parametros);
            } 
        } catch (error) {
            throw error; 
        }
    }

    // Chequeo preventivo de stock, de solo lectura (sin UPDATE, sin FOR UPDATE) - pensado
    // para llamarse desde el front ANTES de facturar (ConfirmarFacturacion en
    // addmod-ventas), no reemplaza el chequeo con lock de ActualizarInventario. Ese
    // sigue siendo la unica garantia real contra una condicion de carrera entre este
    // chequeo y el guardado final (dos cajas vendiendo el mismo talle a la vez); esto
    // es una red adicional para el caso comun, que hoy se detecta recien en Agregar,
    // DESPUES de haber pedido el CAE a AFIP - accion irreversible. Caso real que motivo
    // esto: Factura A PtoVenta 12 Nro 80 (sep-2026), CAE emitido en ARCA y venta nunca
    // persistida porque el talle no alcanzaba.
    async ValidarStockVenta(productos: any[], relacion?: { nroRelacionado?: number, tipoRelacionado?: string }): Promise<void> {
        if (!Array.isArray(productos) || productos.length === 0) return;

        const connection = await db.getConnection();
        try {
            for (const detalle of productos) {
                // Mismo gate que ActualizarInventario: un item no catalogado
                // (tipoItem = PRESUPUESTO) no tiene talles ni linea de talle.
                if (detalle.tipoItem === TipoItemVenta.PRESUPUESTO) continue;
                if (!detalle.tallesSeleccionados || !detalle.idLineaTalle) continue;

                const seleccionados = detalle.tallesSeleccionados.split(",").map((t: string) => t.trim());
                const lineaTalle = await MiscRepo.ObtenerLineaDeTalle(detalle.idLineaTalle);

                for (const talle of seleccionados) {
                    const index = lineaTalle.talles.indexOf(talle);
                    if (index === -1) continue;

                    const campoTx = `t${index + 1}`;
                    const cantRequerida = Number(detalle[campoTx]) || 0;
                    if (cantRequerida <= 0) continue;

                    const [rowsStock]: any = await connection.query(
                        `SELECT cantidad FROM talles_producto WHERE talle = ? AND idProducto = ?`,
                        [talle, detalle.idProducto]
                    );
                    const cantidadActual = Number(rowsStock[0]?.cantidad ?? 0);
                    if (cantidadActual < cantRequerida) {
                        throw new AppError(
                            CodigoError.VALIDACION,
                            `No hay stock suficiente en el talle ${talle} (disponible: ${cantidadActual}, solicitado: ${cantRequerida}).`,
                            400
                        );
                    }
                }
            }

            // Reservas de NE Aprobadas (misma regla que al guardar, de solo lectura): el stock
            // físico alcanza pero puede estar reservado para otro documento. Si la venta sale de una
            // NE, lo que ese documento ya reservó no se vuelve a exigir.
            const origen = await this.ObtenerIdOrigenReserva(connection, relacion?.nroRelacionado, relacion?.tipoRelacionado);
            await this.ValidarDisponibleReservas(connection, productos, { origenReserva: origen, bloquear: false });
        } finally {
            connection.release();
        }
    }

    async ActualizarInventarioOrden(connection, idProd, nroTalle, cantidad, idLineaTalle, operacion):Promise<void>{
        try {
            const lineaTalle = await MiscRepo.ObtenerLineaDeTalle(idLineaTalle);
            const talle = lineaTalle.talles[nroTalle - 1];

            const consulta = `UPDATE talles_producto SET cantidad = cantidad ${operacion} ? 
                              WHERE talle = ? AND idProducto = ?`;

            const parametros = [cantidad, talle, idProd];
            await connection.query(consulta, parametros);
             
        } catch (error) {
            throw error; 
        }
    }
}

async function ObtenerQuery(filtros:any, pedidos:boolean = false, proyectados:boolean = false):Promise<string>{
    try {
        //#region VARIABLES
        let query:string;
        let filtro:string = "";
        let orden:string = "";
        let paginado:string = "";
    
        let count:string = "";
        let endCount:string = "";
        //#endregion

        // #region FILTROS
        if (filtros.busqueda != null && filtros.busqueda != "") {
            filtro += " AND (p.nombre LIKE '%"+ filtros.busqueda + "%' OR p.codigo LIKE '%" + filtros.busqueda + "%')";
        }
        if(filtros.tipo != null && filtros.tipo != 0){
            filtro += " AND p.idTipo = " + filtros.tipo + " ";
        }
        if(filtros.subtipo != null && filtros.subtipo != 0){
            filtro += " AND p.idSubtipo = " + filtros.subtipo + " ";
        }
        if(filtros.genero != null && filtros.genero != 0){
            filtro += " AND p.idGenero = " + filtros.genero + " ";
        }
        if(filtros.material != null && filtros.material != 0){
            filtro += " AND p.idMaterial = " + filtros.material + " ";
        }
        if(filtros.color != null && filtros.color != 0){
            filtro += " AND p.idColor = " + filtros.color + " ";
        }
        if(filtros.temporada != null && filtros.temporada != 0){
            filtro += " AND p.idTemporada = " + filtros.temporada + " ";
        }
        if (filtros.id != null && filtros.id != "") 
            filtro += " AND p.id = "+ filtros.id + "";
        
        if (pedidos == true) 
            filtro += " AND v.idProceso = 6";
        // #endregion

        // #region ORDENAMIENTO
        if (filtros.orden != null && filtros.orden != ""){
            orden += " ORDER BY "+ filtros.orden + " " + filtros.direccion;
        }
        else{
            orden += " ORDER BY p.nombre DESC";
        }    
        // #endregion

        // if (esTotal)
        // {//Si esTotal agregamos para obtener un total de la consulta
        //     count = "SELECT COUNT(*) AS total FROM ( ";
        //     endCount = " ) as subquery";
        // }
        // else
        // {//De lo contrario paginamos
        //     console.log(filtros.tamanioPagina)
        //     if(!esExcel){ 
        //         if (filtros.tamanioPagina != null)
        //             paginado = " LIMIT " + filtros.tamanioPagina + " OFFSET " + ((filtros.pagina - 1) * filtros.tamanioPagina);
        //     }
        // }
            
        let condicionAdicional = pedidos == true ? "vp.idProducto," : "";
        let having = "";

        if (proyectados == true) {
            having = `
            HAVING 
                t1 + t2 + t3 + t4 + t5 + 
                t6 + t7 + t8 + t9 + t10 > 0
            `;
        }

        query = count +
                " SELECT p.*, tp.descripcion tipo, stp.descripcion subtipo, c.descripcion color, c.hexa, " +
                " g.descripcion genero, g.abreviatura abrevGenero, m.descripcion material, t.descripcion temporada, t.abreviatura abrevTemporada, ";
                
                if(pedidos == false && proyectados == false){
                    query += 
                    "pro.descripcion proceso, pro.abreviatura abrevProceso," +
                    "SUM(CASE WHEN pt.ubicacion = 0 THEN pt.cantidad ELSE 0 END) AS t1," +
                    "SUM(CASE WHEN pt.ubicacion = 1 THEN pt.cantidad ELSE 0 END) AS t2," +
                    "SUM(CASE WHEN pt.ubicacion = 2 THEN pt.cantidad ELSE 0 END) AS t3," +
                    "SUM(CASE WHEN pt.ubicacion = 3 THEN pt.cantidad ELSE 0 END) AS t4," +
                    "SUM(CASE WHEN pt.ubicacion = 4 THEN pt.cantidad ELSE 0 END) AS t5," +
                    "SUM(CASE WHEN pt.ubicacion = 5 THEN pt.cantidad ELSE 0 END) AS t6," +
                    "SUM(CASE WHEN pt.ubicacion = 6 THEN pt.cantidad ELSE 0 END) AS t7," +
                    "SUM(CASE WHEN pt.ubicacion = 7 THEN pt.cantidad ELSE 0 END) AS t8," +
                    "SUM(CASE WHEN pt.ubicacion = 8 THEN pt.cantidad ELSE 0 END) AS t9," +
                    "SUM(CASE WHEN pt.ubicacion = 9 THEN pt.cantidad ELSE 0 END) AS t10" +
                    " FROM productos p " +
                    " LEFT JOIN talles_producto pt ON pt.idProducto = p.id " 

                }

                if(pedidos == true){
                    query += 
                    `
                   'PEDIDOS APROBADOS' AS proceso, 'APROB' AS abrevProceso,
                    SUM(t1) AS t1,
                        SUM(t2) AS t2,
                        SUM(t3) AS t3,
                        SUM(t4) AS t4,
                        SUM(t5) AS t5,
                        SUM(t6) AS t6,
                        SUM(t7) AS t7,
                        SUM(t8) AS t8,
                        SUM(t9) AS t9,
                        SUM(t10) AS t10
                    FROM ventas_productos vp
                    INNER JOIN ventas v 
                        ON vp.idVenta = v.id 
                        AND v.fechaBaja IS NULL 
                        AND (v.estado = 'Pendiente' OR v.estado = 'Aprobado')
                    INNER JOIN productos p ON p.id = vp.idProducto 
                    `
                }

                if(proyectados == true){
                    query += 
                    `
                    'PROYECTADO' AS proceso, 
                        'PROY' AS abrevProceso,

                        SUM(GREATEST(IFNULL(op.t1,0) - IFNULL(r.t1, 0) - IFNULL(b.t1, 0), 0)) AS t1,
                        SUM(GREATEST(IFNULL(op.t2,0) - IFNULL(r.t2, 0) - IFNULL(b.t2, 0), 0)) AS t2,
                        SUM(GREATEST(IFNULL(op.t3,0) - IFNULL(r.t3, 0) - IFNULL(b.t3, 0), 0)) AS t3,
                        SUM(GREATEST(IFNULL(op.t4,0) - IFNULL(r.t4, 0) - IFNULL(b.t4, 0), 0)) AS t4,
                        SUM(GREATEST(IFNULL(op.t5,0) - IFNULL(r.t5, 0) - IFNULL(b.t5, 0), 0)) AS t5,
                        SUM(GREATEST(IFNULL(op.t6,0) - IFNULL(r.t6, 0) - IFNULL(b.t6, 0), 0)) AS t6,
                        SUM(GREATEST(IFNULL(op.t7,0) - IFNULL(r.t7, 0) - IFNULL(b.t7, 0), 0)) AS t7,
                        SUM(GREATEST(IFNULL(op.t8,0) - IFNULL(r.t8, 0) - IFNULL(b.t8, 0), 0)) AS t8,
                        SUM(GREATEST(IFNULL(op.t9,0) - IFNULL(r.t9, 0) - IFNULL(b.t9, 0), 0)) AS t9,
                        SUM(GREATEST(IFNULL(op.t10,0) - IFNULL(r.t10, 0) - IFNULL(b.t10, 0), 0)) AS t10

                        FROM ordenes_productos op
                        INNER JOIN productos p ON p.id = op.idProducto
                        INNER JOIN ordenes_ingreso oi ON oi.id = op.idOrden AND oi.baja IS NULL

                        LEFT JOIN (
                            SELECT 
                                r.idOrden,
                                rt.idProducto,

                                SUM(CASE WHEN rt.talle = 't1' THEN rt.cantidad ELSE 0 END) AS t1,
                                SUM(CASE WHEN rt.talle = 't2' THEN rt.cantidad ELSE 0 END) AS t2,
                                SUM(CASE WHEN rt.talle = 't3' THEN rt.cantidad ELSE 0 END) AS t3,
                                SUM(CASE WHEN rt.talle = 't4' THEN rt.cantidad ELSE 0 END) AS t4,
                                SUM(CASE WHEN rt.talle = 't5' THEN rt.cantidad ELSE 0 END) AS t5,
                                SUM(CASE WHEN rt.talle = 't6' THEN rt.cantidad ELSE 0 END) AS t6,
                                SUM(CASE WHEN rt.talle = 't7' THEN rt.cantidad ELSE 0 END) AS t7,
                                SUM(CASE WHEN rt.talle = 't8' THEN rt.cantidad ELSE 0 END) AS t8,
                                SUM(CASE WHEN rt.talle = 't9' THEN rt.cantidad ELSE 0 END) AS t9,
                                SUM(CASE WHEN rt.talle = 't10' THEN rt.cantidad ELSE 0 END) AS t10

                            FROM recepciones_talles_producto rt
                            INNER JOIN recepciones r ON r.id = rt.idRecepcion
                            GROUP BY r.idOrden, rt.idProducto
                        ) r 
                        ON r.idProducto = op.idProducto 
                        AND r.idOrden = op.idOrden

                        LEFT JOIN (
                            SELECT 
                                idOrden,
                                idProducto,
                                IFNULL(t1, 0) AS t1,
                                IFNULL(t2, 0) AS t2,
                                IFNULL(t3, 0) AS t3,
                                IFNULL(t4, 0) AS t4,
                                IFNULL(t5, 0) AS t5,
                                IFNULL(t6, 0) AS t6,
                                IFNULL(t7, 0) AS t7,
                                IFNULL(t8, 0) AS t8,
                                IFNULL(t9, 0) AS t9,
                                IFNULL(t10, 0) AS t10
                            FROM ordenes_productos_bajas
                        ) b
                        ON b.idProducto = op.idProducto
                        AND b.idOrden = op.idOrden
                    `
                }

                query +=
                " LEFT JOIN procesos pro ON pro.id = p.idProceso " +
                " LEFT JOIN tipos_producto tp ON tp.id = p.idTipo " +
                " LEFT JOIN subtipos_producto stp ON stp.id = p.idSubtipo " +
                " LEFT JOIN generos g ON g.id = p.idGenero " +
                " LEFT JOIN colores c ON c.id = p.idColor " +
                " LEFT JOIN materiales m ON m.id = p.idMaterial " +
                " LEFT JOIN temporadas t ON t.id = p.idTemporada " +
                " WHERE p.fechaBaja IS NULL " +
                filtro +
                " GROUP BY p.id, p.nombre, p.codigo, p.moldeleria, p.imagen, p.idProceso, p.idTipo, " +
                " p.idSubtipo, p.idGenero, p.idMaterial, " +
                " pro.descripcion, pro.abreviatura, tp.descripcion, stp.descripcion, " +
                condicionAdicional +
                " g.descripcion, g.abreviatura, m.descripcion, c.descripcion, c.hexa, t.descripcion, t.abreviatura " +
                having +
                orden +
                paginado +
                endCount;

        return query;
            
    } catch (error) {
        throw error; 
    }
}

async function ObtenerQueryProdPresupuesto(filtros:any,esTotal:boolean):Promise<string>{
    try {
        //#region VARIABLES
        let query:string;
        let filtro:string = "";
        let paginado:string = "";
    
        let count:string = "";
        let endCount:string = "";
        //#endregion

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
            " SELECT * FROM productos_presupuesto " +
            " ORDER BY id DESC" +
            paginado +
            endCount;

        return query;
            
    } catch (error) {
        throw error; 
    }
}

async function ObtenerRelacionados(codigo:string, idProducto:number):Promise<any>{
    const connection = await db.getConnection();
    try {
        const consulta = " SELECT p.id, p.idColor, c.descripcion, c.hexa " +
                         " FROM productos p " +
                         " JOIN colores c ON c.id = p.idColor " +
                         " WHERE p.codigo = ? AND p.id <> ? AND p.fechaBaja IS NULL ";

        const [rows] = await connection.query(consulta,[codigo, idProducto]);
        const relacionados:Relacionado[] = [];
           
        if (Array.isArray(rows)) {
            for (let i = 0; i < rows.length; i++) { 
                const row = rows[i];

                const relacionado:Relacionado = new Relacionado();
                relacionado.idProducto = row['id'];
                relacionado.color = new Color({
                    id: row['idColor'],
                    descripcion: row['descripcion'],
                    hexa: row['hexa']
                })

                relacionados.push(relacionado);
            }
        }

        return relacionados;

    } catch (error) {
        throw error; 
    } finally{
        connection.release();
    }
    
}

async function ValidarExistencia(connection, data:any, modificando:boolean):Promise<any>{
    try {
        let consulta = " SELECT id FROM productos WHERE fechaBaja IS NULL AND codigo = ? ";
        if(modificando) consulta += " AND id <> ? ";
        
        const parametros = [data.codigo.toUpperCase(), data.id];
        const rows = await connection.query(consulta,parametros);

        if(rows[0].length > 0) return true;
        
        return false;
        
    } catch (error) {
        throw error; 
    }
}

// Traduce un ER_DUP_ENTRY del UNIQUE de talles_producto.codigo_barra a un mensaje
// legible, indicando con que articulo choca. Devuelve null si el error no es este caso
// (para que el catch que llama lo siga tratando como error real y lo relance).
async function MensajeSiCodigoBarraDuplicado(connection, error:any): Promise<string|null> {
    if (error?.code !== 'ER_DUP_ENTRY') return null;

    const match = /Duplicate entry '([^']+)'/.exec(error.sqlMessage ?? error.message ?? '');
    const codigoChocado = match?.[1];
    if (!codigoChocado) return null;

    try {
        const rows = await connection.query(
            `SELECT p.codigo, p.nombre, tp.talle
             FROM talles_producto tp
             JOIN productos p ON p.id = tp.idProducto
             WHERE tp.codigo_barra = ?
             LIMIT 1`,
            [codigoChocado]
        );
        const choque = Array.isArray(rows[0]) ? rows[0][0] : null;

        return choque
            ? `Ya existe un artículo con el código de barra ${codigoChocado}: ${choque.codigo} - ${choque.nombre} (talle ${choque.talle}).`
            : `Ya existe un artículo con el código de barra ${codigoChocado}.`;
    } catch {
        return `Ya existe un artículo con el código de barra ${codigoChocado}.`;
    }
}

async function ValidarExistenciaProductoPresupuesto(connection, data:any, modificando:boolean):Promise<any>{
    try {
        let consulta = " SELECT id FROM productos_presupuesto WHERE codigo = ? ";
        if(modificando) consulta += " AND id <> ? ";
        const parametros = [data.codigo.toUpperCase(), data.id];
        const rows = await connection.query(consulta,parametros);

        if(rows[0].length > 0) return true;
        
        return false;
        
    } catch (error) {
        throw error; 
    }
}

async function ObtenerUltimoProducto(connection):Promise<number>{
    try {
        const rows = await connection.query(" SELECT id FROM productos ORDER BY id DESC LIMIT 1 ");
        let resultado:number = 0;

        if([rows][0][0].length==0){
            resultado = 1;
        }else{
            resultado = rows[0][0].id + 1;
        }

        return resultado;

    } catch (error) {
        throw error; 
    }
}

async function InsertTalleProducto(connection, elemento):Promise<void>{
    try {
        const consulta = " INSERT INTO talles_producto(idProducto, idLineaTalle, talle, ubicacion, precio, costo, cantidad, codigo_barra) " +
                         " VALUES(?, ?, ?, ?, ?, ?, ?, ?) ";

        
        if(!elemento.cantidad || elemento.cantidad == "") elemento.cantidad = 0;

        // costo nace NULL si no viene en el payload (talle nuevo cargado por un rol sin
        // permiso de costo) - nunca 0 por default, para no confundir "sin cargar" con "cuesta cero".
        const parametros = [elemento.idProducto, elemento.idLineaTalle, elemento.talle, elemento.ubicacion, elemento.precio, elemento.costo ?? null, elemento.cantidad, elemento.codigoBarra];
        await connection.query(consulta, parametros);
        
    } catch (error) {
        throw error; 
    }
}

async function InsertColorProducto(connection, idColor, idProducto):Promise<void>{
    try {
        const consulta = " INSERT INTO colores_producto(idColor, idProducto) " +
                         " VALUES(?, ?) ";

        const parametros = [idColor, idProducto];
        await connection.query(consulta, parametros);
        
    } catch (error) {
        throw error; 
    }
}

export const ProductosRepo = new ProductosRepository();