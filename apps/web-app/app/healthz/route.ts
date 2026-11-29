// The web container's liveness probe (compose's healthcheck, CI's images job). It
// answers from the web-app alone and never calls api-service: a down API is the api
// container's health, and must not also mark the web container unhealthy. Next 16
// renders a GET handler on every request (`ƒ /healthz` in the build output).
export function GET(): Response {
  return new Response("ok", {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}
