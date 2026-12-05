export type Auth = { context_id: string; credential: string };

export type WireRequest = { command: string; auth?: Auth; payload?: unknown };

export type WireResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };
