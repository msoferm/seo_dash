export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export function handleCors(req: Request): Response | null {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  return null;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * For jobs that can run longer than the platform's 150s "no data sent" limit (writing a long article):
 * the response starts at once and a space is sent every 15s until the job ends, then the JSON result.
 * Leading spaces are valid JSON whitespace. The status is already 200 by then, so a failure is sent as
 * { __error: message } — the frontend's invokeLongFn turns it back into an error.
 */
export function keepAliveJson(work: () => Promise<unknown>): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let open = true;
      const send = (s: string) => { if (!open) return; try { controller.enqueue(enc.encode(s)); } catch (_e) { open = false; } };
      send(" ");
      const beat = setInterval(() => send(" "), 15000);
      work()
        .then((r) => send(JSON.stringify(r ?? null)), (e) => send(JSON.stringify({ __error: (e as Error)?.message || String(e) })))
        .finally(() => { clearInterval(beat); if (open) { open = false; try { controller.close(); } catch (_e) { /* already closed */ } } });
    },
  });
  return new Response(stream, { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } });
}

export function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ error: message }, status);
}
