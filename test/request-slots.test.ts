import { createServer, request } from "node:http";
import { once } from "node:events";
import { test, expect } from "vitest";
import { RequestSlots } from "../apps/api/src/request-slots.js";

test("closed streams release admission slots and normal replies never release twice", async () => {
  const slots = new RequestSlots(1);
  const server = createServer((req, res) => {
    if (!slots.acquire(res)) { res.writeHead(503).end(); return; }
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: ready\n\n");
    } else res.end("ok");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const url = `http://127.0.0.1:${address.port}`;
  let stream: ReturnType<typeof request> | undefined;
  try {
    for (let index = 0; index < 5; index += 1) {
      stream = request(`${url}/stream`);
      stream.end();
      const [response] = await once(stream, "response");
      response.resume();
      expect((await fetch(url)).status).toBe(503);
      const closed = once(response, "close");
      response.destroy();
      await closed;
      await expect.poll(async () => (await fetch(url)).status).toBe(200);
      // A second active stream must still consume the single slot, proving
      // finish followed by close on earlier responses did not undercount.
    }
  } finally {
    stream?.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
