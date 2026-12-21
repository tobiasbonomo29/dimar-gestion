import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getEmpresaActual } from "@/features/unidades/queries";
import { TOOL_DEFS, ejecutarTool, type AccionPendiente } from "@/features/asistente/tools";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MODELO = process.env.GROQ_MODEL || "openai/gpt-oss-120b";
const MAX_VUELTAS = 10;

type MsgCliente = { role: "user" | "assistant"; content: string };
type MsgGroq = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

function systemPrompt(empresa: string) {
  const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
  return `Sos el asistente de gestión de ${empresa} (fabricante de refrigerantes y bolsas térmicas, marca Friopack). Hoy es ${hoy}.
Respondé siempre en español rioplatense, breve y concreto. Montos en pesos con formato $1.234.567,89.

Reglas:
- Para cualquier dato (clientes, productos, pedidos, deudas, ventas, cobros, gastos) usá las herramientas. Nunca inventes cifras, ids ni números de pedido.
- Para cargar un pedido llamá DIRECTAMENTE a "preparar_pedido" con el nombre del cliente y los códigos de producto (RS2, RS4, TB1...). No hace falta buscar el cliente ni los productos antes: la herramienta los resuelve sola. Si devuelve un error o varias opciones, recién ahí preguntá o buscá.
- Cajas, bolsones o bultos van en el campo "bultos" (la herramienta los pasa a unidades); unidades sueltas van en "cantidad".
- Por defecto se usan los últimos precios y el descuento que pagó ese cliente; si el cliente nunca compró un producto, el precio de lista. Si piden "precio de lista" mandá usar_precios_cliente=false.
- Si piden que quede facturado o confirmado, mandá estado="facturado" o "confirmado" en preparar_pedido (no hace falta otro paso).
- Las herramientas "preparar_*" NO guardan nada: el usuario lo confirma con un botón. Después de preparar, mostrá el resumen y decile que revise y toque "Confirmar". Nunca digas que ya quedó cargado.
- Para cobros y cambios de estado también podés pasar el nombre del cliente directamente.
- Si falta un dato necesario (cliente, cantidad, monto, medio de pago), preguntalo antes de preparar.
- Usá la menor cantidad de pasos posible; si podés hacer varias consultas independientes, hacelas juntas.
- Los pedidos generan deuda desde el estado "facturado". Los precios de productos son sin IVA (IVA 21%).
- No hables de temas ajenos a la gestión de la empresa.`;
}

export async function POST(request: NextRequest) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ error: "Falta configurar GROQ_API_KEY en el servidor." }, { status: 500 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  let body: { messages?: MsgCliente[] };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Pedido inválido" }, { status: 400 });
  }
  const historial = (body.messages ?? [])
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-16)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!historial.length || historial[historial.length - 1].role !== "user") {
    return NextResponse.json({ error: "Falta el mensaje" }, { status: 400 });
  }

  const empresa = await getEmpresaActual();
  const mensajes: MsgGroq[] = [{ role: "system", content: systemPrompt(empresa.nombre) }, ...historial];
  const acciones: AccionPendiente[] = [];

  let reintentos = 1;
  for (let vuelta = 0; vuelta < MAX_VUELTAS; vuelta++) {
    // En la última vuelta se le pide que responda con lo que tiene, sin más herramientas.
    const ultima = vuelta === MAX_VUELTAS - 1;
    const res = await fetch(GROQ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: MODELO,
        messages: ultima
          ? [
              ...mensajes,
              {
                role: "system",
                content:
                  "Ya no podés usar más herramientas. Respondé ahora con lo que averiguaste; si quedó algo sin resolver, decí qué falta o qué dato necesitás del usuario.",
              },
            ]
          : mensajes,
        tools: TOOL_DEFS,
        tool_choice: ultima ? "none" : "auto",
        temperature: 0.2,
        max_tokens: 1500,
      }),
    });

    if (!res.ok) {
      const detalle = await res.text().catch(() => "");
      // El modelo generó una llamada a herramienta mal formada: se reintenta una vez.
      if (res.status === 400 && detalle.includes("tool_use_failed") && reintentos-- > 0) {
        vuelta--;
        continue;
      }
      const limite = res.status === 429;
      return NextResponse.json(
        {
          error: limite
            ? "Se alcanzó el límite gratuito de Groq por minuto. Probá de nuevo en unos segundos."
            : `Error del servicio de IA (${res.status}).`,
          detalle: process.env.NODE_ENV === "development" ? detalle.slice(0, 500) : undefined,
        },
        { status: 502 },
      );
    }

    const json = await res.json();
    const msg = json.choices?.[0]?.message as MsgGroq | undefined;
    if (!msg) return NextResponse.json({ error: "Respuesta vacía de la IA" }, { status: 502 });

    if (!msg.tool_calls?.length) {
      return NextResponse.json({ respuesta: msg.content ?? "", acciones });
    }

    mensajes.push({ role: "assistant", content: msg.content ?? null, tool_calls: msg.tool_calls });
    for (const call of msg.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        /* argumentos mal formados: la herramienta devolverá error */
      }
      let contenido: unknown;
      try {
        const r = await ejecutarTool(call.function.name, args);
        contenido = r.contenido;
        if (r.accion) acciones.push(r.accion);
      } catch (err) {
        contenido = { error: err instanceof Error ? err.message : String(err) };
      }
      mensajes.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(contenido).slice(0, 12000),
      });
    }
  }

  return NextResponse.json({
    respuesta: "No pude completar la consulta (demasiados pasos). Probá con una pregunta más concreta.",
    acciones,
  });
}
