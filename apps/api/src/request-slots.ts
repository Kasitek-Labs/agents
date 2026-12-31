import type { ServerResponse } from "node:http";

/** Counts live responses, including streams that bypass Fastify's response hook. */
export class RequestSlots {
  private active = 0;

  constructor(private readonly limit: number) {}

  get activeCount(): number {
    return this.active;
  }

  acquire(response: ServerResponse): boolean {
    if (this.active >= this.limit) return false;
    this.active += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.active -= 1;
      response.off("finish", release);
      response.off("close", release);
    };
    response.once("finish", release);
    response.once("close", release);
    return true;
  }
}
