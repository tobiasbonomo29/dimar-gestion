import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createPedido, cambiarEstadoPedido } from "@/features/pedidos/actions";
import { registrarPago } from "@/features/pagos/actions";
import type { AccionPendiente } from "@/features/asistente/tools";

export const dynamic = "force-dynamic";

/**
 * Ejecuta una acción que el asistente preparó y el usuario confirmó con el
 * botón. Reusa las mismas server actions (y validaciones) que los formularios.
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ ok: false, error: "No autorizado" }, { status: 401 });

  let accion: AccionPendiente;
  try {
    accion = (await request.json()).accion;
  } catch {
    return NextResponse.json({ ok: false, error: "Pedido inválido" }, { status: 400 });
  }

  switch (accion?.tipo) {
    case "crear_pedido": {
      const d = accion.datos;
      const r = await createPedido({
        cliente_id: d.cliente_id,
        vendedor_id: "",
        origen: "",
        fecha_estimada_entrega: d.fecha_estimada_entrega ?? "",
        descuento_porcentaje: String(d.descuento_porcentaje ?? 0),
        iva_porcentaje: "21",
        notas: d.notas ?? "",
        items: d.items.map((i) => ({
          producto_id: i.producto_id,
          variante_id: null,
          descripcion: i.descripcion,
          cantidad: String(i.cantidad),
          precio_unitario: String(i.precio_unitario),
        })),
      });
      if (!r.ok) return NextResponse.json(r);
      const { data } = await supabase.from("pedidos").select("numero").eq("id", r.data.id).maybeSingle();
      let estado = "cotizado";
      let aviso = "";
      if (d.estado_final && d.estado_final !== "cotizado") {
        const c = await cambiarEstadoPedido(r.data.id, d.estado_final, "Desde el asistente IA");
        if (c.ok) estado = d.estado_final;
        else aviso = ` No se pudo pasar a ${d.estado_final}: ${c.error}`;
      }
      return NextResponse.json({
        ok: true,
        mensaje: `Pedido #${data?.numero ?? ""} creado (${estado}).${aviso}`,
        href: `/pedidos/${r.data.id}`,
      });
    }

    case "registrar_pago": {
      const d = accion.datos;
      const r = await registrarPago({
        cliente_id: d.cliente_id,
        pedido_id: d.pedido_id ?? undefined,
        monto: d.monto,
        fecha: d.fecha,
        medio_pago: d.medio_pago,
        nota: d.nota || undefined,
      });
      if (!r.ok) return NextResponse.json(r);
      return NextResponse.json({ ok: true, mensaje: "Cobro registrado.", href: `/clientes/${d.cliente_id}` });
    }

    case "cambiar_estado": {
      const d = accion.datos;
      const r = await cambiarEstadoPedido(d.pedido_id, d.estado, d.nota || undefined);
      if (!r.ok) return NextResponse.json(r);
      return NextResponse.json({ ok: true, mensaje: "Estado actualizado.", href: `/pedidos/${d.pedido_id}` });
    }

    default:
      return NextResponse.json({ ok: false, error: "Acción desconocida" }, { status: 400 });
  }
}
