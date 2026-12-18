"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bot, Check, Loader2, Send, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { AccionPendiente } from "@/features/asistente/tools";

type EstadoAccion = "pendiente" | "ejecutando" | "hecha" | "descartada" | "error";

type Mensaje = {
  role: "user" | "assistant";
  content: string;
  acciones?: { accion: AccionPendiente; estado: EstadoAccion; resultado?: string; href?: string }[];
};

const SUGERENCIAS = [
  "¿Quiénes nos deben plata?",
  "¿Cuánto facturamos este mes?",
  "Mostrame los últimos 5 pedidos",
  "Cargá un pedido de 10 cajas de RS3 para…",
];

const STORAGE = "dimar-asistente-chat";

/** Muestra el **texto** del modelo en negrita (sin interpretar otro markdown). */
function conNegritas(texto: string) {
  return texto.split(/(\*\*[^*]+\*\*)/g).map((parte, i) =>
    parte.startsWith("**") && parte.endsWith("**") ? <strong key={i}>{parte.slice(2, -2)}</strong> : parte,
  );
}

export function ChatWidget() {
  const router = useRouter();
  const [abierto, setAbierto] = useState(false);
  const [mensajes, setMensajes] = useState<Mensaje[]>([]);
  const [texto, setTexto] = useState("");
  const [cargando, setCargando] = useState(false);
  const finRef = useRef<HTMLDivElement>(null);

  // Conserva la charla al navegar entre páginas (por sesión del navegador).
  useEffect(() => {
    try {
      const guardado = sessionStorage.getItem(STORAGE);
      if (guardado) setMensajes(JSON.parse(guardado));
    } catch {}
  }, []);
  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE, JSON.stringify(mensajes.slice(-40)));
    } catch {}
    finRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [mensajes, cargando]);

  async function enviar(contenido: string) {
    const t = contenido.trim();
    if (!t || cargando) return;
    const nuevos: Mensaje[] = [...mensajes, { role: "user", content: t }];
    setMensajes(nuevos);
    setTexto("");
    setCargando(true);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: nuevos.map(({ role, content }) => ({ role, content })) }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Error");
      const acciones = ((json.acciones ?? []) as AccionPendiente[]).map((accion) => ({
        accion,
        estado: "pendiente" as EstadoAccion,
      }));
      setMensajes([...nuevos, { role: "assistant", content: json.respuesta || "Listo.", acciones }]);
    } catch (err) {
      setMensajes([
        ...nuevos,
        { role: "assistant", content: `⚠️ ${err instanceof Error ? err.message : "No pude responder."}` },
      ]);
    } finally {
      setCargando(false);
    }
  }

  function actualizarAccion(mi: number, ai: number, cambios: Partial<NonNullable<Mensaje["acciones"]>[number]>) {
    setMensajes((prev) =>
      prev.map((m, i) =>
        i !== mi ? m : { ...m, acciones: m.acciones?.map((a, j) => (j === ai ? { ...a, ...cambios } : a)) },
      ),
    );
  }

  async function confirmar(mi: number, ai: number, accion: AccionPendiente) {
    actualizarAccion(mi, ai, { estado: "ejecutando" });
    try {
      const res = await fetch("/api/chat/ejecutar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accion }),
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error ?? "No se pudo guardar");
      actualizarAccion(mi, ai, { estado: "hecha", resultado: json.mensaje, href: json.href });
      router.refresh();
    } catch (err) {
      actualizarAccion(mi, ai, { estado: "error", resultado: err instanceof Error ? err.message : "Error" });
    }
  }

  return (
    <>
      {!abierto && (
        <button
          type="button"
          onClick={() => setAbierto(true)}
          className="fixed bottom-4 right-4 z-50 flex h-12 items-center gap-2 rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground shadow-lg transition hover:opacity-90"
          aria-label="Abrir asistente"
        >
          <Bot className="h-5 w-5" />
          <span className="hidden sm:inline">Asistente</span>
        </button>
      )}

      {abierto && (
        <div className="fixed inset-0 z-50 flex flex-col bg-background sm:inset-auto sm:bottom-4 sm:right-4 sm:h-[600px] sm:max-h-[calc(100vh-2rem)] sm:w-[400px] sm:rounded-xl sm:border sm:shadow-2xl">
          <div className="flex items-center justify-between border-b px-4 py-3">
            <div className="flex items-center gap-2">
              <Bot className="h-5 w-5 text-primary" />
              <div className="leading-tight">
                <p className="text-sm font-semibold">Asistente IA</p>
                <p className="text-xs text-muted-foreground">Consultas, pedidos y cobros</p>
              </div>
            </div>
            <div className="flex items-center gap-1">
              {mensajes.length > 0 && (
                <Button variant="ghost" size="icon" onClick={() => setMensajes([])} aria-label="Nueva conversación" title="Nueva conversación">
                  <Trash2 className="h-4 w-4" />
                </Button>
              )}
              <Button variant="ghost" size="icon" onClick={() => setAbierto(false)} aria-label="Cerrar">
                <X className="h-4 w-4" />
              </Button>
            </div>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
            {mensajes.length === 0 && (
              <div className="space-y-3 pt-2">
                <p className="text-sm text-muted-foreground">
                  Preguntame por clientes, deudas, ventas, cobros o gastos, o pedime que cargue un pedido o un cobro.
                  Antes de guardar cualquier cosa te pido confirmación.
                </p>
                <div className="flex flex-wrap gap-2">
                  {SUGERENCIAS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => (s.endsWith("…") ? setTexto(s.slice(0, -1)) : enviar(s))}
                      className="rounded-full border px-3 py-1 text-xs hover:bg-accent"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {mensajes.map((m, mi) => (
              <div key={mi} className={cn("flex flex-col gap-2", m.role === "user" ? "items-end" : "items-start")}>
                <div
                  className={cn(
                    "max-w-[90%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm",
                    m.role === "user" ? "bg-primary text-primary-foreground" : "bg-muted",
                  )}
                >
                  {conNegritas(m.content)}
                </div>
                {m.acciones?.map((a, ai) => (
                  <div key={ai} className="w-[90%] rounded-lg border bg-card p-3 text-sm">
                    <p className="whitespace-pre-wrap">{a.accion.resumen}</p>
                    {a.estado === "pendiente" && (
                      <div className="mt-2 flex gap-2">
                        <Button size="sm" onClick={() => confirmar(mi, ai, a.accion)}>
                          <Check className="mr-1 h-4 w-4" /> Confirmar
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => actualizarAccion(mi, ai, { estado: "descartada" })}>
                          Descartar
                        </Button>
                      </div>
                    )}
                    {a.estado === "ejecutando" && (
                      <p className="mt-2 flex items-center gap-1 text-muted-foreground">
                        <Loader2 className="h-4 w-4 animate-spin" /> Guardando…
                      </p>
                    )}
                    {a.estado === "hecha" && (
                      <p className="mt-2 text-green-600">
                        ✓ {a.resultado}{" "}
                        {a.href && (
                          <Link href={a.href} className="underline">
                            Ver
                          </Link>
                        )}
                      </p>
                    )}
                    {a.estado === "descartada" && <p className="mt-2 text-muted-foreground">Descartado.</p>}
                    {a.estado === "error" && <p className="mt-2 text-red-600">✗ {a.resultado}</p>}
                  </div>
                ))}
              </div>
            ))}

            {cargando && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Pensando…
              </div>
            )}
            <div ref={finRef} />
          </div>

          <form
            className="flex items-end gap-2 border-t p-3"
            onSubmit={(e) => {
              e.preventDefault();
              enviar(texto);
            }}
          >
            <textarea
              value={texto}
              onChange={(e) => setTexto(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  enviar(texto);
                }
              }}
              rows={1}
              placeholder="Escribí tu consulta…"
              className="max-h-32 min-h-10 flex-1 resize-none rounded-md border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <Button type="submit" size="icon" disabled={cargando || !texto.trim()} aria-label="Enviar">
              <Send className="h-4 w-4" />
            </Button>
          </form>
        </div>
      )}
    </>
  );
}
