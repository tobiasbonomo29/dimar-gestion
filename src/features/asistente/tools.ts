import { createClient } from "@/lib/supabase/server";
import { ESTADOS_GENERAN_DEUDA, ESTADOS_PEDIDO, MEDIOS_PAGO } from "@/lib/constants";
import type { EstadoPedido, MedioPago } from "@/types/database";

/**
 * Herramientas del asistente IA.
 *
 * - Las de LECTURA se ejecutan directo con el cliente de Supabase del usuario
 *   logueado (RLS: solo ve los datos de su unidad de negocio).
 * - Las de ESCRITURA (crear pedido, registrar pago, cambiar estado) NO tocan la
 *   base: arman una "acción pendiente" que la interfaz muestra con un botón
 *   Confirmar. Recién al confirmar se ejecuta (ver /api/chat/ejecutar).
 */

type Supa = Awaited<ReturnType<typeof createClient>>;

export type AccionPendiente =
  | {
      tipo: "crear_pedido";
      resumen: string;
      datos: {
        cliente_id: string;
        notas: string;
        fecha_estimada_entrega: string;
        descuento_porcentaje?: number;
        /** Estado en que queda el pedido después de crearlo (default: cotizado). */
        estado_final?: EstadoPedido;
        items: {
          producto_id: string | null;
          descripcion: string;
          cantidad: number;
          precio_unitario: number;
        }[];
      };
    }
  | {
      tipo: "registrar_pago";
      resumen: string;
      datos: {
        cliente_id: string;
        pedido_id: string | null;
        monto: number;
        fecha: string;
        medio_pago: MedioPago;
        nota: string;
      };
    }
  | {
      tipo: "cambiar_estado";
      resumen: string;
      datos: { pedido_id: string; estado: EstadoPedido; nota: string };
    };

const ESTADOS = Object.keys(ESTADOS_PEDIDO) as EstadoPedido[];
const MEDIOS = Object.keys(MEDIOS_PAGO) as MedioPago[];

const money = (n: number) =>
  "$" + Number(n).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const hoy = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });

/** Definiciones en formato OpenAI/Groq "tools" (ver TOOL_DEFS más abajo). */
const TOOL_DEFS_BASE = [
  {
    type: "function",
    function: {
      name: "buscar_clientes",
      description: "Busca clientes por razón social, CUIT o email. Devuelve id, razón social y datos de contacto.",
      parameters: {
        type: "object",
        properties: { texto: { type: "string", description: "Parte del nombre, CUIT o email" } },
        required: ["texto"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_productos",
      description: "Busca productos activos por nombre o código (ej. RS3, TB1). Devuelve id, código, nombre, precio de lista y stock.",
      parameters: {
        type: "object",
        properties: { texto: { type: "string", description: "Nombre o código. Vacío = todos" } },
        required: ["texto"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_pedidos",
      description: "Lista pedidos recientes, opcionalmente filtrados por cliente y/o estado.",
      parameters: {
        type: "object",
        properties: {
          cliente_id: { type: "string", description: "id del cliente (de buscar_clientes)" },
          estado: { type: "string", enum: ESTADOS },
          limite: { type: "number", description: "Máximo de pedidos (default 10, máx 25)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_pedido",
      description: "Detalle de un pedido por su número: cliente, estado, ítems, total, pagos y saldo.",
      parameters: {
        type: "object",
        properties: { numero: { type: "number" } },
        required: ["numero"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "deudas_clientes",
      description:
        "Cuenta corriente: cuánto debe cada cliente (pedidos facturados o posteriores menos pagos). Sin cliente_id devuelve los deudores ordenados por saldo.",
      parameters: {
        type: "object",
        properties: { cliente_id: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "resumen_ventas",
      description: "Total facturado entre dos fechas (por fecha de facturación), con el detalle por cliente. Excluye clientes internos.",
      parameters: {
        type: "object",
        properties: {
          desde: { type: "string", description: "YYYY-MM-DD" },
          hasta: { type: "string", description: "YYYY-MM-DD" },
        },
        required: ["desde", "hasta"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "resumen_cobros",
      description: "Pagos de clientes recibidos entre dos fechas, con total y detalle.",
      parameters: {
        type: "object",
        properties: {
          desde: { type: "string", description: "YYYY-MM-DD" },
          hasta: { type: "string", description: "YYYY-MM-DD" },
        },
        required: ["desde", "hasta"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "resumen_egresos",
      description: "Gastos/compras (egresos) entre dos fechas, totalizados por categoría.",
      parameters: {
        type: "object",
        properties: {
          desde: { type: "string", description: "YYYY-MM-DD" },
          hasta: { type: "string", description: "YYYY-MM-DD" },
        },
        required: ["desde", "hasta"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "precios_cliente",
      description:
        "Últimos precios que se le cobraron a un cliente por cada producto (según sus pedidos anteriores) y el descuento de su último pedido.",
      parameters: {
        type: "object",
        properties: { cliente: { type: "string", description: "id o nombre del cliente" } },
        required: ["cliente"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "preparar_pedido",
      description:
        "Prepara un pedido nuevo para que el usuario lo confirme. Se puede llamar DIRECTAMENTE con el nombre del cliente y los códigos de producto (RS2, TB1...), sin buscar antes. " +
        "Cantidades: usá 'bultos' si piden cajas/bolsones/bultos (el sistema convierte a unidades) o 'cantidad' si piden unidades. " +
        "Precio: si no se indica, usa el último precio que pagó ese cliente por el producto y, si nunca lo compró, el de lista.",
      parameters: {
        type: "object",
        properties: {
          cliente: { type: "string", description: "id o nombre del cliente" },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                codigo: { type: "string", description: "Código o nombre del producto (ej. RS4)" },
                producto_id: { type: "string", description: "Alternativa a codigo" },
                bultos: { type: "number", description: "Cantidad de cajas / bolsones / bultos" },
                cantidad: { type: "number", description: "Cantidad en unidades (si no se usa bultos)" },
                precio_unitario: { type: "number", description: "Precio por unidad sin IVA. Omitir para usar el del cliente" },
              },
            },
          },
          usar_precios_cliente: { type: "boolean", description: "Default true. false = precio de lista" },
          descuento_porcentaje: { type: "number", description: "Omitir para usar el del último pedido del cliente" },
          estado: {
            type: "string",
            enum: ["cotizado", "confirmado", "facturado"],
            description: "Estado en que queda el pedido (default cotizado). Ej: 'marcalo como facturado' → facturado",
          },
          notas: { type: "string" },
          fecha_estimada_entrega: { type: "string", description: "YYYY-MM-DD, opcional" },
        },
        required: ["cliente", "items"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "preparar_pago",
      description: "Prepara el registro de un cobro de un cliente para que el usuario lo confirme.",
      parameters: {
        type: "object",
        properties: {
          cliente_id: { type: "string", description: "id o nombre del cliente" },
          pedido_numero: { type: "number", description: "Número de pedido al que se imputa (opcional)" },
          monto: { type: "number" },
          fecha: { type: "string", description: "YYYY-MM-DD (default hoy)" },
          medio_pago: { type: "string", enum: MEDIOS },
          nota: { type: "string" },
        },
        required: ["cliente_id", "monto", "medio_pago"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "preparar_cambio_estado",
      description: "Prepara el cambio de estado de un pedido para que el usuario lo confirme.",
      parameters: {
        type: "object",
        properties: {
          numero: { type: "number" },
          estado: { type: "string", enum: ESTADOS },
          nota: { type: "string" },
        },
        required: ["numero", "estado"],
      },
    },
  },
];

/**
 * Groq valida los argumentos contra el schema y el modelo a veces manda null en
 * los parámetros opcionales: se los declara como "tipo | null" para que no
 * rechace la llamada (las herramientas ya tratan null como "no informado").
 */
function permitirNull(schema: Record<string, unknown>): Record<string, unknown> {
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return schema;
  const req = new Set((schema.required as string[] | undefined) ?? []);
  const nuevas: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    let p = { ...v };
    if (p.type === "array" && p.items) p.items = permitirNull(p.items as Record<string, unknown>);
    if (p.type === "object") p = permitirNull(p);
    if (!req.has(k)) {
      p.type = [p.type, "null"];
      if (Array.isArray(p.enum)) p.enum = [...(p.enum as unknown[]), null];
    }
    nuevas[k] = p;
  }
  return { ...schema, properties: nuevas };
}

export const TOOL_DEFS = TOOL_DEFS_BASE.map((t) => ({
  ...t,
  function: { ...t.function, parameters: permitirNull(t.function.parameters) },
}));

export type ToolResult = { contenido: unknown; accion?: AccionPendiente };

type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown) => (typeof v === "number" ? v : Number(v));
const like = (s: string) => `%${s.replace(/[%_,()]/g, " ").trim()}%`;

const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const normal = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

type ClienteMin = { id: string; razon_social: string };

/** Resuelve un cliente por id o por nombre/CUIT. Si hay varias coincidencias devuelve las opciones. */
async function resolverCliente(db: Supa, ref: string): Promise<{ cliente?: ClienteMin; error?: string; opciones?: string[] }> {
  if (!ref) return { error: "Falta el cliente" };
  if (ES_UUID.test(ref)) {
    const { data } = await db.from("clientes").select("id, razon_social").eq("id", ref).maybeSingle();
    return data ? { cliente: data } : { error: "No existe un cliente con ese id" };
  }
  const { data } = await db
    .from("clientes")
    .select("id, razon_social")
    .or(`razon_social.ilike.${like(ref)},cuit.ilike.${like(ref)}`)
    .limit(10);
  const lista = (data ?? []) as ClienteMin[];
  if (lista.length === 1) return { cliente: lista[0] };
  const exacto = lista.find((c) => normal(c.razon_social) === normal(ref));
  if (exacto) return { cliente: exacto };
  if (!lista.length) return { error: `No encontré ningún cliente que coincida con "${ref}"` };
  return { error: "Hay varios clientes que coinciden: preguntale al usuario cuál.", opciones: lista.map((c) => c.razon_social) };
}

type ProductoMin = {
  id: string;
  codigo: string | null;
  nombre: string;
  precio_base: number;
  unidades_por_bulto: number | null;
  tipo_bulto: string | null;
};

/** Últimos precios (por producto) y descuento del último pedido no cancelado de un cliente. */
async function preciosDelCliente(db: Supa, clienteId: string) {
  const { data: peds } = await db
    .from("pedidos")
    .select("id, numero, descuento_porcentaje, fecha_creacion")
    .eq("cliente_id", clienteId)
    .neq("estado", "cancelado")
    .order("numero", { ascending: false })
    .limit(50);
  const pedidos = (peds ?? []) as { id: string; numero: number; descuento_porcentaje: number | null; fecha_creacion: string }[];
  const precios = new Map<string, { precio: number; pedido: number; fecha: string }>();
  if (pedidos.length) {
    const { data: items } = await db
      .from("pedido_items")
      .select("producto_id, precio_unitario, pedido_id")
      .in(
        "pedido_id",
        pedidos.map((p) => p.id),
      );
    const orden = new Map(pedidos.map((p) => [p.id, p]));
    const filas = ((items ?? []) as { producto_id: string | null; precio_unitario: number; pedido_id: string }[])
      .filter((i) => i.producto_id && orden.has(i.pedido_id))
      .sort((a, b) => orden.get(b.pedido_id)!.numero - orden.get(a.pedido_id)!.numero);
    for (const i of filas) {
      if (!precios.has(i.producto_id!)) {
        const p = orden.get(i.pedido_id)!;
        precios.set(i.producto_id!, { precio: Number(i.precio_unitario), pedido: p.numero, fecha: p.fecha_creacion });
      }
    }
  }
  return { precios, descuento: pedidos.length ? Number(pedidos[0].descuento_porcentaje ?? 0) : 0, ultimoPedido: pedidos[0]?.numero };
}

async function pedidoPorNumero(db: Supa, numero: number) {
  const { data } = await db
    .from("pedidos")
    .select("id, numero, estado, total, cliente_id, clientes(razon_social)")
    .eq("numero", numero)
    .maybeSingle();
  return data as
    | { id: string; numero: number; estado: EstadoPedido; total: number; cliente_id: string; clientes: { razon_social: string } | null }
    | null;
}

export async function ejecutarTool(nombre: string, args: Args): Promise<ToolResult> {
  const db = await createClient();

  switch (nombre) {
    case "buscar_clientes": {
      const t = str(args.texto);
      let q = db
        .from("clientes")
        .select("id, razon_social, cuit, email, telefono, condicion_pago_dias")
        .order("razon_social")
        .limit(10);
      if (t) q = q.or(`razon_social.ilike.${like(t)},cuit.ilike.${like(t)},email.ilike.${like(t)}`);
      const { data, error } = await q;
      return { contenido: error ? { error: error.message } : data };
    }

    case "buscar_productos": {
      const t = str(args.texto);
      let q = db
        .from("productos")
        .select("id, codigo, nombre, precio_base, stock, unidad_medida, unidades_por_bulto")
        .eq("activo", true)
        .order("nombre")
        .limit(20);
      if (t) q = q.or(`nombre.ilike.${like(t)},codigo.ilike.${like(t)}`);
      const { data, error } = await q;
      return { contenido: error ? { error: error.message } : data };
    }

    case "listar_pedidos": {
      const limite = Math.min(Math.max(num(args.limite) || 10, 1), 25);
      let q = db
        .from("pedidos")
        .select("numero, estado, total, fecha_creacion, fecha_facturacion, clientes(razon_social)")
        .order("numero", { ascending: false })
        .limit(limite);
      if (str(args.cliente_id)) q = q.eq("cliente_id", str(args.cliente_id));
      if (ESTADOS.includes(args.estado as EstadoPedido)) q = q.eq("estado", args.estado as EstadoPedido);
      const { data, error } = await q;
      return { contenido: error ? { error: error.message } : data };
    }

    case "ver_pedido": {
      const { data, error } = await db
        .from("pedidos")
        .select(
          "id, numero, estado, subtotal, descuento_porcentaje, iva_monto, total, fecha_creacion, fecha_facturacion, notas, clientes(razon_social), pedido_items(descripcion, cantidad, precio_unitario, subtotal)",
        )
        .eq("numero", num(args.numero))
        .maybeSingle();
      if (error) return { contenido: { error: error.message } };
      if (!data) return { contenido: { error: "No existe ese número de pedido" } };
      const { data: pagos } = await db
        .from("pagos")
        .select("monto, fecha, medio_pago, nota")
        .eq("pedido_id", data.id);
      const pagado = (pagos ?? []).reduce((s, p) => s + Number(p.monto), 0);
      return { contenido: { ...data, pagos, pagado, saldo: Number(data.total) - pagado } };
    }

    case "deudas_clientes": {
      const clienteId = str(args.cliente_id);
      let qp = db
        .from("pedidos")
        .select("cliente_id, total, clientes(razon_social, excluir_facturacion)")
        .in("estado", ESTADOS_GENERAN_DEUDA)
        .limit(5000);
      let qg = db.from("pagos").select("cliente_id, monto").limit(10000);
      if (clienteId) {
        qp = qp.eq("cliente_id", clienteId);
        qg = qg.eq("cliente_id", clienteId);
      }
      const [{ data: peds, error: e1 }, { data: pags, error: e2 }] = await Promise.all([qp, qg]);
      if (e1 || e2) return { contenido: { error: (e1 ?? e2)!.message } };
      const m = new Map<string, { cliente: string; interno: boolean; facturado: number; pagado: number }>();
      for (const p of (peds ?? []) as unknown as { cliente_id: string; total: number; clientes: { razon_social: string; excluir_facturacion: boolean } | null }[]) {
        const r = m.get(p.cliente_id) ?? {
          cliente: p.clientes?.razon_social ?? "?",
          interno: !!p.clientes?.excluir_facturacion,
          facturado: 0,
          pagado: 0,
        };
        r.facturado += Number(p.total);
        m.set(p.cliente_id, r);
      }
      for (const p of pags ?? []) {
        const r = m.get(p.cliente_id);
        if (r) r.pagado += Number(p.monto);
      }
      const filas = [...m.values()]
        .map((r) => ({ ...r, saldo: Math.round((r.facturado - r.pagado) * 100) / 100 }))
        .filter((r) => clienteId || r.saldo > 1)
        .sort((a, b) => b.saldo - a.saldo);
      const externos = filas.filter((r) => !r.interno);
      const internos = filas.filter((r) => r.interno);
      return {
        contenido: {
          nota: "Los clientes internos (ej. Valmax) no son deuda comercial: informalos aparte.",
          total_adeudado_clientes: externos.reduce((s, r) => s + Math.max(r.saldo, 0), 0),
          clientes: externos.slice(0, 40),
          clientes_internos: internos,
        },
      };
    }

    case "resumen_ventas": {
      const { data, error } = await db
        .from("pedidos")
        .select("numero, total, fecha_facturacion, clientes(razon_social, excluir_facturacion)")
        .in("estado", ESTADOS_GENERAN_DEUDA)
        .gte("fecha_facturacion", str(args.desde))
        .lte("fecha_facturacion", str(args.hasta))
        .limit(5000);
      if (error) return { contenido: { error: error.message } };
      const filas = ((data ?? []) as unknown as {
        total: number;
        clientes: { razon_social: string; excluir_facturacion: boolean } | null;
      }[]).filter((p) => !p.clientes?.excluir_facturacion);
      const porCliente = new Map<string, number>();
      for (const p of filas) {
        const k = p.clientes?.razon_social ?? "?";
        porCliente.set(k, (porCliente.get(k) ?? 0) + Number(p.total));
      }
      return {
        contenido: {
          pedidos: filas.length,
          total_facturado: filas.reduce((s, p) => s + Number(p.total), 0),
          por_cliente: [...porCliente].map(([cliente, total]) => ({ cliente, total })).sort((a, b) => b.total - a.total).slice(0, 30),
        },
      };
    }

    case "resumen_cobros": {
      const { data, error } = await db
        .from("pagos")
        .select("monto, fecha, medio_pago, nota, clientes(razon_social), pedidos(numero)")
        .gte("fecha", str(args.desde))
        .lte("fecha", str(args.hasta))
        .order("fecha")
        .limit(500);
      if (error) return { contenido: { error: error.message } };
      return {
        contenido: {
          total: (data ?? []).reduce((s, p) => s + Number(p.monto), 0),
          cantidad: data?.length ?? 0,
          detalle: (data ?? []).slice(0, 40),
        },
      };
    }

    case "resumen_egresos": {
      const { data, error } = await db
        .from("egresos")
        .select("monto, categoria, concepto, fecha")
        .gte("fecha", str(args.desde))
        .lte("fecha", str(args.hasta))
        .limit(2000);
      if (error) return { contenido: { error: error.message } };
      const porCat = new Map<string, number>();
      for (const e of data ?? []) porCat.set(e.categoria ?? "Sin categoría", (porCat.get(e.categoria ?? "Sin categoría") ?? 0) + Number(e.monto));
      return {
        contenido: {
          total: (data ?? []).reduce((s, e) => s + Number(e.monto), 0),
          por_categoria: [...porCat].map(([categoria, total]) => ({ categoria, total })).sort((a, b) => b.total - a.total),
        },
      };
    }

    case "precios_cliente": {
      const rc = await resolverCliente(db, str(args.cliente) || str(args.cliente_id));
      if (!rc.cliente) return { contenido: { error: rc.error, opciones: rc.opciones } };
      const { precios, descuento, ultimoPedido } = await preciosDelCliente(db, rc.cliente.id);
      const ids = [...precios.keys()];
      const { data: prods } = ids.length
        ? await db.from("productos").select("id, codigo, nombre").in("id", ids)
        : { data: [] as { id: string; codigo: string | null; nombre: string }[] };
      return {
        contenido: {
          cliente: rc.cliente.razon_social,
          ultimo_pedido: ultimoPedido ?? null,
          descuento_ultimo_pedido: descuento,
          precios: (prods ?? []).map((p) => ({
            codigo: p.codigo,
            producto: p.nombre,
            precio_unitario_sin_iva: precios.get(p.id)!.precio,
            del_pedido: precios.get(p.id)!.pedido,
          })),
        },
      };
    }

    case "preparar_pedido": {
      const rc = await resolverCliente(db, str(args.cliente) || str(args.cliente_id));
      if (!rc.cliente) return { contenido: { error: rc.error, opciones: rc.opciones } };
      const cliente = rc.cliente;
      const lineas = Array.isArray(args.items) ? (args.items as Args[]) : [];
      if (!lineas.length) return { contenido: { error: "El pedido necesita al menos un ítem" } };

      const { data: prodsData } = await db
        .from("productos")
        .select("id, codigo, nombre, precio_base, unidades_por_bulto, tipo_bulto")
        .eq("activo", true)
        .limit(1000);
      const prods = (prodsData ?? []) as ProductoMin[];
      const usarCliente = args.usar_precios_cliente !== false;
      const hist = await preciosDelCliente(db, cliente.id);

      const items: { producto_id: string; descripcion: string; cantidad: number; precio_unitario: number }[] = [];
      const detalle: string[] = [];
      const errores: string[] = [];
      for (const it of lineas) {
        const ref = str(it.producto_id) || str(it.codigo);
        let p: ProductoMin | undefined;
        if (ES_UUID.test(ref)) p = prods.find((x) => x.id === ref);
        else {
          const n = normal(ref);
          p =
            prods.find((x) => x.codigo && normal(x.codigo) === n) ??
            (() => {
              const c = prods.filter((x) => normal(x.nombre).includes(n) || (x.codigo && normal(x.codigo).includes(n)));
              return c.length === 1 ? c[0] : undefined;
            })();
        }
        if (!p) {
          errores.push(`No encontré el producto "${ref}"`);
          continue;
        }
        let cantidad: number;
        let como = "";
        const bultos = it.bultos !== undefined && it.bultos !== null ? num(it.bultos) : NaN;
        if (bultos > 0) {
          if (!p.unidades_por_bulto) {
            errores.push(`${p.codigo ?? p.nombre} no tiene cargadas las unidades por bulto: preguntá cuántas unidades son`);
            continue;
          }
          cantidad = bultos * p.unidades_por_bulto;
          como = ` (${bultos} ${p.tipo_bulto ?? "bulto"}${bultos === 1 ? "" : "s"} × ${p.unidades_por_bulto})`;
        } else {
          cantidad = num(it.cantidad);
        }
        if (!(cantidad > 0)) {
          errores.push(`Cantidad inválida para ${p.codigo ?? p.nombre}`);
          continue;
        }
        let precio: number;
        let origen: string;
        if (it.precio_unitario !== undefined && it.precio_unitario !== null && it.precio_unitario !== "") {
          precio = num(it.precio_unitario);
          origen = "indicado";
        } else if (usarCliente && hist.precios.has(p.id)) {
          const h = hist.precios.get(p.id)!;
          precio = h.precio;
          origen = `precio del pedido #${h.pedido}`;
        } else {
          precio = Number(p.precio_base);
          origen = usarCliente ? "precio de lista (el cliente nunca lo compró)" : "precio de lista";
        }
        const descripcion = p.codigo ? `${p.codigo} - ${p.nombre}` : p.nombre;
        items.push({ producto_id: p.id, descripcion, cantidad, precio_unitario: precio });
        detalle.push(`• ${cantidad} × ${descripcion}${como} a ${money(precio)} (${origen})`);
      }
      if (errores.length) return { contenido: { error: errores.join(". "), items_ok: detalle } };

      const descuento =
        args.descuento_porcentaje !== undefined && args.descuento_porcentaje !== null
          ? num(args.descuento_porcentaje) || 0
          : usarCliente
            ? hist.descuento
            : 0;
      const estado = (["cotizado", "confirmado", "facturado"] as EstadoPedido[]).includes(args.estado as EstadoPedido)
        ? (args.estado as EstadoPedido)
        : "cotizado";
      const bruto = items.reduce((s, i) => s + i.cantidad * i.precio_unitario, 0);
      const neto = bruto * (1 - descuento / 100);
      const resumen =
        `Nuevo pedido para ${cliente.razon_social} (queda ${ESTADOS_PEDIDO[estado].label.toLowerCase()}):\n` +
        detalle.join("\n") +
        (descuento ? `\nDescuento ${descuento}%` : "") +
        `\nNeto ${money(neto)} + IVA 21% = ${money(neto * 1.21)}`;
      const accion: AccionPendiente = {
        tipo: "crear_pedido",
        resumen,
        datos: {
          cliente_id: cliente.id,
          notas: str(args.notas),
          fecha_estimada_entrega: str(args.fecha_estimada_entrega),
          descuento_porcentaje: descuento,
          estado_final: estado,
          items,
        },
      };
      return { contenido: { preparado: true, esperando_confirmacion_del_usuario: resumen }, accion };
    }

    case "preparar_pago": {
      const rc = await resolverCliente(db, str(args.cliente_id));
      if (!rc.cliente) return { contenido: { error: rc.error, opciones: rc.opciones } };
      const cliente = rc.cliente;
      const monto = num(args.monto);
      if (!(monto > 0)) return { contenido: { error: "Monto inválido" } };
      const medio = args.medio_pago as MedioPago;
      if (!MEDIOS.includes(medio)) return { contenido: { error: "Medio de pago inválido" } };
      let pedidoId: string | null = null;
      let ped = "";
      if (args.pedido_numero !== undefined && args.pedido_numero !== null && args.pedido_numero !== "") {
        const p = await pedidoPorNumero(db, num(args.pedido_numero));
        if (!p) return { contenido: { error: "No existe ese número de pedido" } };
        if (p.cliente_id !== cliente.id) return { contenido: { error: `El pedido #${p.numero} es de otro cliente (${p.clientes?.razon_social})` } };
        pedidoId = p.id;
        ped = ` imputado al pedido #${p.numero}`;
      }
      const fecha = /^\d{4}-\d{2}-\d{2}$/.test(str(args.fecha)) ? str(args.fecha) : hoy();
      const resumen = `Registrar cobro de ${cliente.razon_social}: ${money(monto)} por ${MEDIOS_PAGO[medio].toLowerCase()} el ${fecha}${ped}.`;
      const accion: AccionPendiente = {
        tipo: "registrar_pago",
        resumen,
        datos: { cliente_id: cliente.id, pedido_id: pedidoId, monto, fecha, medio_pago: medio, nota: str(args.nota) },
      };
      return { contenido: { preparado: true, esperando_confirmacion_del_usuario: resumen }, accion };
    }

    case "preparar_cambio_estado": {
      const p = await pedidoPorNumero(db, num(args.numero));
      if (!p) return { contenido: { error: "No existe ese número de pedido" } };
      const estado = args.estado as EstadoPedido;
      if (!ESTADOS.includes(estado)) return { contenido: { error: "Estado inválido" } };
      const resumen = `Pasar el pedido #${p.numero} (${p.clientes?.razon_social}) de "${ESTADOS_PEDIDO[p.estado].label}" a "${ESTADOS_PEDIDO[estado].label}".`;
      const accion: AccionPendiente = { tipo: "cambiar_estado", resumen, datos: { pedido_id: p.id, estado, nota: str(args.nota) } };
      return { contenido: { preparado: true, esperando_confirmacion_del_usuario: resumen }, accion };
    }

    default:
      return { contenido: { error: `Herramienta desconocida: ${nombre}` } };
  }
}
