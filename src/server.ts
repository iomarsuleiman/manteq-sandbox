// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Wareed

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { Sandbox, SandboxError } from "./simulator.js";

// The HTTP surface mirrors the Manteq API paths the SDKs call, so pointing an
// SDK at http://localhost:<port> with a mq_test_ key runs your integration
// against the simulator. Live keys are refused outright.

const MAX_BODY_BYTES = 64 * 1024;

type Route = {
  method: "GET" | "POST" | "DELETE";
  pattern: RegExp;
  handle: (sandbox: Sandbox, params: string[], body: Record<string, unknown>, url: URL) => unknown;
};

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" ? v : Number.NaN);
const record = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).filter(([, value]) => typeof value === "string")) as Record<string, string>
    : undefined;

const ROUTES: Route[] = [
  {
    method: "POST", pattern: /^\/checkouts$/,
    handle: (s, _, b) => s.createCheckout({
      ...(b.price_id !== undefined ? { price_id: str(b.price_id) ?? "" } : { amount: num(b.amount), currency: str(b.currency) ?? "" }),
      ...(b.quantity !== undefined ? { quantity: num(b.quantity) } : {}),
      description: str(b.description), customer_email: str(b.customer_email), customer_reference: str(b.customer_reference), metadata: record(b.metadata),
    }),
  },
  { method: "POST", pattern: /^\/customers$/, handle: (s, _, b) => s.upsertCustomer({ external_reference: str(b.external_reference) ?? "", email: str(b.email) ?? "", name: b.name === null ? null : str(b.name) }) },
  { method: "GET", pattern: /^\/customers\/([^/]+)$/, handle: (s, [id]) => s.getCustomer(id) },
  {
    method: "POST", pattern: /^\/customers\/([^/]+)$/,
    handle: (s, [id], b) => s.updateCustomer(id, { ...(b.email !== undefined ? { email: str(b.email) ?? "" } : {}), ...(b.name !== undefined ? { name: b.name === null ? null : str(b.name) ?? null } : {}) }),
  },
  { method: "DELETE", pattern: /^\/customers\/([^/]+)$/, handle: (s, [id]) => s.deleteCustomer(id) },
  { method: "GET", pattern: /^\/customers\/([^/]+)\/entitlements$/, handle: (s, [id]) => s.customerEntitlements(id) },
  { method: "POST", pattern: /^\/customer-portal-sessions$/, handle: (s, _, b) => s.portalSession(str(b.customer_id) ?? "") },
  { method: "POST", pattern: /^\/entitlements\/check$/, handle: (s, _, b) => s.checkEntitlement({ customer_id: str(b.customer_id), customer_reference: str(b.customer_reference), feature: str(b.feature) ?? "" }) },
  { method: "POST", pattern: /^\/meter-events$/, handle: (s, _, b) => s.recordUsage(b.events as Parameters<Sandbox["recordUsage"]>[0]) },
  {
    method: "GET", pattern: /^\/sandbox\/usage$/,
    handle: (s, _, __, url) => s.usageTotal(url.searchParams.get("customer_id") ?? "", url.searchParams.get("meter") ?? ""),
  },
  {
    method: "POST", pattern: /^\/sandbox\/prices$/,
    handle: (s, _, b) => s.addPrice({ id: str(b.id) ?? "", amount: num(b.amount), currency: str(b.currency) ?? "", description: str(b.description), features: Array.isArray(b.features) ? b.features.filter((f): f is string => typeof f === "string") : [], interval: b.interval == null ? null : str(b.interval) as "month" | "year" }),
  },
  { method: "GET", pattern: /^\/checkouts\/([^/]+)$/, handle: (s, [id]) => s.getCheckout(id) },
  {
    method: "GET", pattern: /^\/subscriptions$/,
    handle: (s, _, __, url) => s.listSubscriptions({
      customer_id: url.searchParams.get("customer_id") ?? undefined, status: url.searchParams.get("status") ?? undefined,
      limit: Number(url.searchParams.get("limit") ?? 50) || 50, starting_after: url.searchParams.get("starting_after") ?? undefined,
    }),
  },
  { method: "GET", pattern: /^\/subscriptions\/([^/]+)$/, handle: (s, [id]) => s.getSubscription(id) },
  { method: "POST", pattern: /^\/subscriptions\/([^/]+)\/cancel$/, handle: (s, [id], b) => s.cancelSubscription(id, b.at_period_end !== false) },
  { method: "POST", pattern: /^\/subscriptions\/([^/]+)\/resume$/, handle: (s, [id]) => s.resumeSubscription(id) },
  { method: "GET", pattern: /^\/subscriptions\/([^/]+)\/seats$/, handle: (s, [id], _, url) => s.listSeats(id, url.searchParams.get("assignee") ?? undefined) },
  { method: "POST", pattern: /^\/subscriptions\/([^/]+)\/seats$/, handle: (s, [id], b) => s.assignSeat(id, str(b.assignee) ?? "") },
  { method: "DELETE", pattern: /^\/subscriptions\/([^/]+)\/seats\/([^/]+)$/, handle: (s, [id, seatId]) => s.releaseSeat(id, seatId) },
  { method: "POST", pattern: /^\/sandbox\/subscriptions\/([^/]+)\/renewal-outcome$/, handle: (s, [id], b) => s.setRenewalOutcome(id, b.outcome as "succeeded" | "failed") },
  {
    method: "POST", pattern: /^\/checkouts\/([^/]+)\/pay$/,
    handle: (s, [id], b) => s.pay(id, {
      customer_email: str(b.customer_email) ?? "",
      customer_name: str(b.customer_name) ?? "",
      buyer_terms_accepted: b.buyer_terms_accepted === true,
      method: str(b.method) as Parameters<Sandbox["pay"]>[1]["method"],
      card_number: str(b.card_number),
      wallet_number: str(b.wallet_number),
      test_outcome: b.test_outcome === "failed" ? "failed" : b.test_outcome === "succeeded" ? "succeeded" : undefined,
    }),
  },
  { method: "POST", pattern: /^\/sandbox\/checkouts\/([^/]+)\/challenge$/, handle: (s, [id], b) => s.completeChallenge(id, b.passed !== false) },
  {
    method: "GET", pattern: /^\/orders$/,
    handle: (s, _, __, url) => {
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 20) || 20));
      return { object: "list", data: s.listOrders().slice(0, limit) };
    },
  },
  { method: "GET", pattern: /^\/orders\/([^/]+)$/, handle: (s, [id]) => s.getOrder(id) },
  { method: "GET", pattern: /^\/orders\/([^/]+)\/refunds$/, handle: (s, [id]) => s.listRefunds(id) },
  { method: "POST", pattern: /^\/orders\/([^/]+)\/refunds$/, handle: (s, [id], b) => s.refund(id, { amount: num(b.amount), reason: str(b.reason) ?? "" }) },
  { method: "POST", pattern: /^\/sandbox\/orders\/([^/]+)\/dispute$/, handle: (s, [id]) => s.openDispute(id) },
  { method: "POST", pattern: /^\/sandbox\/disputes\/([^/]+)\/resolve$/, handle: (s, [id], b) => s.resolveDispute(id, b.outcome as "won" | "lost") },
  {
    method: "POST", pattern: /^\/sandbox\/payouts$/,
    handle: (s, _, b) => s.simulatePayout({ amount: num(b.amount), currency: str(b.currency) ?? "", outcome: b.outcome === "failed" ? "failed" : "paid" }),
  },
  {
    method: "POST", pattern: /^\/sandbox\/clock\/advance$/,
    handle: async (s, _, b) => {
      const now = s.advance(num(b.seconds) * 1000);
      return { object: "clock", now: new Date(now).toISOString(), delivered: await s.deliverWebhooks() };
    },
  },
  {
    method: "POST", pattern: /^\/sandbox\/webhooks\/deliver$/,
    handle: async (s) => ({ object: "delivery_run", delivered: await s.deliverWebhooks(), pending: s.pendingDeliveries().length }),
  },
  {
    method: "GET", pattern: /^\/events$/,
    handle: (s, _, __, url) => ({ object: "list", data: s.events(Number(url.searchParams.get("limit") ?? 100) || 100) }),
  },
];

export function authorize(header: string | undefined) {
  const match = /^Bearer\s+(\S+)$/.exec(header ?? "");
  if (!match) throw new SandboxError(401, "unauthorized", "Send Authorization: Bearer mq_test_...");
  if (match[1].startsWith("mq_live_")) throw new SandboxError(403, "live_key_refused", "The sandbox never accepts live keys. Use a mq_test_ key.");
  if (!match[1].startsWith("mq_test_")) throw new SandboxError(401, "unauthorized", "The sandbox accepts mq_test_ keys only.");
}

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new SandboxError(413, "payload_too_large", "Request bodies are limited to 64 KB.");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new SandboxError(400, "invalid_json", "The request body must be a JSON object.");
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export async function handle(sandbox: Sandbox, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://sandbox.local");
  try {
    if (!url.pathname.startsWith("/api/v1/")) throw new SandboxError(404, "not_found", "Unknown path.");
    authorize(req.headers.authorization);
    const path = url.pathname.slice("/api/v1".length);
    const candidates = ROUTES.filter((r) => r.pattern.test(path));
    if (!candidates.length) throw new SandboxError(404, "not_found", "This endpoint is not simulated.");
    const route = candidates.find((r) => r.method === req.method);
    if (!route) throw new SandboxError(405, "method_not_allowed", "Method not allowed.");
    const params = route.pattern.exec(path)!.slice(1).map((p) => decodeURIComponent(p));
    const body = req.method === "POST" ? await readJson(req) : {};
    const key = req.method === "POST" ? str(req.headers["idempotency-key"]) : undefined;
    const fingerprint = `${req.method} ${path} ${JSON.stringify(body)}`;
    const result = key
      ? await sandbox.idempotent(key, fingerprint, () => route.handle(sandbox, params, body, url))
      : await route.handle(sandbox, params, body, url);
    send(res, 200, result);
  } catch (err) {
    if (err instanceof SandboxError) send(res, err.status, { error: { code: err.code, message: err.message } });
    else send(res, 500, { error: { code: "api_error", message: "The sandbox hit an unexpected error." } });
  }
}

// Binds to loopback only. The sandbox is a development tool, not a service.
export function startServer(sandbox: Sandbox, port = 4242): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => { void handle(sandbox, req, res); });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const actual = typeof address === "object" && address ? address.port : port;
      resolve({ server, url: `http://127.0.0.1:${actual}` });
    });
  });
}
