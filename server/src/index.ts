import { SignalingHub, type Env } from "./signalingHub";

export { SignalingHub };

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Sparta-Key",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    // 1. Проверка доступности сервера из настроек клиента Sparta
    if (url.pathname === "/" || url.pathname === "/health") {
      return withCors(
        Response.json({
          status: "ok",
          service: "sparta-signaling",
          version: "1.0.0",
          turnBridgeConfigured: Boolean(
            env.CF_TURN_TOKEN_ID && env.CF_TURN_API_TOKEN
          ),
          serverKeyRequired: Boolean(env.SPARTA_SERVER_KEY?.trim()),
          timestamp: Date.now(),
        })
      );
    }

    // 2. Опциональная генерация короткоживущих TURN-кредов через Cloudflare Realtime TURN
    // (если пользователь настроил секреты CF_TURN_TOKEN_ID и CF_TURN_API_TOKEN;
    // иначе клиент использует настроенный вручную Metered.ca / собственный TURN)
    if (url.pathname === "/api/turn-credentials" && request.method === "POST") {
      const requiredKey = env.SPARTA_SERVER_KEY?.trim();
      if (requiredKey) {
        const providedKey = request.headers.get("X-Sparta-Key")?.trim() ?? "";
        if (providedKey !== requiredKey) {
          return withCors(
            Response.json(
              { code: "UNAUTHORIZED", message: "Неверный ключ сервера" },
              { status: 401 }
            )
          );
        }
      }

      const tokenId = env.CF_TURN_TOKEN_ID?.trim();
      const apiToken = env.CF_TURN_API_TOKEN?.trim();
      if (!tokenId || !apiToken) {
        return withCors(
          Response.json({
            configured: false,
            iceServers: [],
          })
        );
      }

      const cfResponse = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(tokenId)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: 86_400 }),
        }
      );

      if (!cfResponse.ok) {
        return withCors(
          Response.json(
            {
              configured: true,
              error: "Не удалось получить TURN-креды от Cloudflare",
              status: cfResponse.status,
            },
            { status: 502 }
          )
        );
      }

      const data = (await cfResponse.json()) as {
        iceServers?: unknown;
      };

      const normalizedServers = Array.isArray(data.iceServers)
        ? data.iceServers
        : data.iceServers
          ? [data.iceServers]
          : [];

      return withCors(
        Response.json({
          configured: true,
          iceServers: normalizedServers,
        })
      );
    }

    // 3. WebSocket Signaling & Presence Hub (единый глобальный SQLite Durable Object)
    if (url.pathname === "/ws") {
      const hubId = env.SIGNALING_HUB.idFromName("sparta-global-hub");
      const stub = env.SIGNALING_HUB.get(hubId);
      return stub.fetch(request);
    }

    return withCors(
      Response.json(
        { code: "NOT_FOUND", message: "Неизвестный маршрут" },
        { status: 404 }
      )
    );
  },
} satisfies ExportedHandler<Env>;
