import { DurableObject } from "cloudflare:workers";

/**
 * Pushes new posts to people watching the site. There is exactly one of these, named "global".
 *
 * Why it cannot run up a large bill:
 * - Time: billing assumes 128 MB, so one object awake for a whole 31-day month uses about 335,000 GB-s,
 *   below the 400,000 included with Workers Paid. It also hibernates between posts. More objects would
 *   remove that ceiling, so do not create them per user, forum or session.
 * - Requests: posts are capped per day, and new connections are rate limited before they get here.
 * - Messages: sending is free. Receiving is billed, so any client that talks is disconnected.
 * - Storage and alarms: none. Do not add timers either, because they stop it hibernating.
 */
export class LiveFeed extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const viewer = request.headers.get("x-viewer") ?? "unknown";
    // Stops one address taking every place.
    if (this.ctx.getWebSockets(viewer).length >= 10) return new Response("Too many", { status: 503 });
    if (this.ctx.getWebSockets().length >= this.env.MAX_LIVE_VIEWERS) return new Response("Full", { status: 503 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [viewer]);
    return new Response(null, { status: 101, webSocket: client });
  }

  async publish(message: string): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message);
      } catch {
        // Already closing.
      }
    }
  }

  /** Used when the live feed is switched off. */
  async closeAll(): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) socket.close(1001, "The live feed is off");
  }

  override async webSocketMessage(socket: WebSocket) {
    socket.close(1008, "This feed is read-only");
  }
}
