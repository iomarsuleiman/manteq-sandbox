// SPDX-License-Identifier: FSL-1.1-ALv2
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { Sandbox, SandboxError, signWebhook, startServer, verifyWebhook } from "../src/index.js";

const pay = { customer_email: "buyer@example.com", customer_name: "Mona", buyer_terms_accepted: true } as const;

function paidOrder(s: Sandbox, amount = 10_000) {
  const c = s.createCheckout({ amount, currency: "EGP" });
  const paid = s.pay(c.id, { ...pay, card_number: "4242 4242 4242 4242" });
  return s.getOrder(paid.order_id!);
}

describe("simulator", () => {
  it("produces the same ids and events for the same script", () => {
    const run = () => {
      const s = new Sandbox();
      const o = paidOrder(s);
      s.refund(o.id, { amount: 2_500, reason: "partial" });
      return s.events().map((e) => `${e.id} ${e.type} ${e.created_at}`);
    };
    expect(run()).toEqual(run());
  });

  it("maps test cards and wallets to outcomes and refuses unknown numbers", () => {
    const s = new Sandbox();
    const declined = s.createCheckout({ amount: 500, currency: "EGP" });
    expect(s.pay(declined.id, { ...pay, card_number: "4000000000000002" })).toMatchObject({ status: "failed", failure_reason: "The payment was declined." });

    const wallet = s.createCheckout({ amount: 500, currency: "EGP" });
    expect(s.pay(wallet.id, { ...pay, method: "wallet", wallet_number: "01000000000" })).toMatchObject({ status: "succeeded" });

    const real = s.createCheckout({ amount: 500, currency: "EGP" });
    expect(() => s.pay(real.id, { ...pay, card_number: "4111111111111111" })).toThrow(/test cards/);
  });

  it("holds a 3D Secure challenge until it is completed", () => {
    const s = new Sandbox();
    const c = s.createCheckout({ amount: 500, currency: "EGP" });
    expect(s.pay(c.id, { ...pay, card_number: "4000000000003220" })).toMatchObject({ status: "pending", next_action: { type: "challenge" } });
    expect(s.completeChallenge(c.id, true)).toMatchObject({ status: "succeeded" });
    expect(() => s.completeChallenge(c.id, true)).toThrow(SandboxError);
  });

  it("refuses double payment and expires open checkouts on the virtual clock", () => {
    const s = new Sandbox();
    const c = s.createCheckout({ amount: 500, currency: "EGP" });
    s.pay(c.id, pay);
    expect(() => s.pay(c.id, pay)).toThrow(/already paid/);
    const stale = s.createCheckout({ amount: 500, currency: "EGP" });
    s.advance(24 * 3600 * 1000);
    expect(s.getCheckout(stale.id).status).toBe("expired");
    expect(s.getCheckout(c.id).status).toBe("succeeded");
  });

  it("tracks partial and full refunds and never refunds more than was paid", () => {
    const s = new Sandbox();
    const o = paidOrder(s, 10_000);
    expect(s.refund(o.id, { amount: 4_000, reason: "a" })).toMatchObject({ refunded_total: 4_000, remaining: 6_000 });
    expect(() => s.refund(o.id, { amount: 6_001, reason: "b" })).toThrow(/between 1 and 6000/);
    s.refund(o.id, { amount: 6_000, reason: "c" });
    expect(s.getOrder(o.id).status).toBe("refunded");
    expect(s.listRefunds(o.id).data).toHaveLength(2);
  });

  it("blocks refunds during a dispute and records its outcome", () => {
    const s = new Sandbox();
    const o = paidOrder(s);
    const d = s.openDispute(o.id);
    expect(() => s.refund(o.id, { amount: 100, reason: "x" })).toThrow(/dispute/);
    s.resolveDispute(d.id, "lost");
    expect(s.getOrder(o.id).dispute).toEqual({ id: d.id, status: "lost" });
    expect(() => s.resolveDispute(d.id, "won")).toThrow(/already resolved/);
  });

  it("simulates paid and failed payouts", () => {
    const s = new Sandbox();
    expect(s.simulatePayout({ amount: 1000, currency: "EGP", outcome: "failed" })).toMatchObject({ status: "failed" });
    expect(s.events(1)[0].type).toBe("payout.failed");
  });

  it("replays an idempotent request and rejects a reused key with a different request", () => {
    const s = new Sandbox();
    const first = s.idempotent("k1", "a", () => s.createCheckout({ amount: 500, currency: "EGP" }));
    expect(s.idempotent("k1", "a", () => s.createCheckout({ amount: 500, currency: "EGP" }))).toEqual(first);
    expect(() => s.idempotent("k1", "b", () => null)).toThrow(/different request/);
  });
});

describe("webhooks", () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  it("signs payloads in the Standard Webhooks format", () => {
    const secret = "whsec_" + Buffer.from("k").toString("base64");
    const headers = signWebhook(secret, "evt_1", 1_700_000_000, "{}");
    expect(verifyWebhook(secret, headers, "{}", 1_700_000_000)).toBe(true);
    expect(verifyWebhook(secret, headers, "{ }", 1_700_000_000)).toBe(false);
    expect(verifyWebhook(secret, headers, "{}", 1_700_000_000 + 301)).toBe(false);
  });

  it("only delivers to localhost", () => {
    expect(() => new Sandbox().addWebhookEndpoint("https://example.com/hook")).toThrow(/localhost/);
  });

  it("delivers signed events, retries failures with backoff and never doubles up", async () => {
    const received: { id: string; valid: boolean }[] = [];
    let failNext = 1;
    const s = new Sandbox();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        if (failNext-- > 0) { res.writeHead(500).end(); return; }
        const h = req.headers as Record<string, string>;
        received.push({ id: h["webhook-id"], valid: verifyWebhook(s.webhookSecret, h, body, Math.floor(s.now() / 1000)) });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => server.close();
    s.addWebhookEndpoint(`http://localhost:${(server.address() as AddressInfo).port}/hook`);

    s.createCheckout({ amount: 500, currency: "EGP" });
    const [a, b] = await Promise.all([s.deliverWebhooks(), s.deliverWebhooks()]);
    expect(a).toBe(0);
    expect(b).toBe(0);
    expect(s.pendingDeliveries()[0]).toMatchObject({ attempts: 1, lastError: "HTTP 500" });

    expect(await s.deliverWebhooks()).toBe(0);
    s.advance(5_000);
    expect(await s.deliverWebhooks()).toBe(1);
    expect(received).toEqual([{ id: s.events(1)[0].id, valid: true }]);
  });
});

describe("HTTP server", () => {
  let stop: (() => void) | undefined;
  afterEach(() => stop?.());

  async function boot() {
    const s = new Sandbox();
    const { server, url } = await startServer(s, 0);
    stop = () => server.close();
    return { s, url };
  }

  it("accepts test keys only", async () => {
    const { url } = await boot();
    const live = await fetch(`${url}/api/v1/orders`, { headers: { authorization: "Bearer mq_live_x" } });
    expect(live.status).toBe(403);
    expect((await live.json()).error.code).toBe("live_key_refused");
    expect((await fetch(`${url}/api/v1/orders`)).status).toBe(401);
    expect((await fetch(`${url}/api/v1/orders`, { headers: { authorization: "Bearer mq_test_x" } })).status).toBe(200);
  });

  it("rejects oversized and malformed bodies and unknown routes", async () => {
    const { url } = await boot();
    const headers = { authorization: "Bearer mq_test_x", "content-type": "application/json" };
    expect((await fetch(`${url}/api/v1/checkouts`, { method: "POST", headers, body: "[1]" })).status).toBe(400);
    expect((await fetch(`${url}/api/v1/checkouts`, { method: "POST", headers, body: JSON.stringify({ pad: "x".repeat(70_000) }) })).status).toBe(413);
    expect((await fetch(`${url}/api/v1/nope`, { headers })).status).toBe(404);
    expect((await fetch(`${url}/api/v1/checkouts`, { headers })).status).toBe(405);
  });
});

describe("customers, entitlements and usage", () => {
  it("links customers like the API, grants features on payment and revokes them on a full refund", () => {
    const s = new Sandbox();
    s.addPrice({ id: "price_pro", amount: 1000, currency: "EGP", features: ["exports"] });
    const legacy = s.createCheckout({ amount: 500, currency: "EGP" });
    s.pay(legacy.id, pay);
    expect(s.upsertCustomer({ external_reference: "u1", email: "buyer@example.com" })).toMatchObject({ created: true });
    expect(() => s.upsertCustomer({ external_reference: "u2", email: "buyer@example.com" })).toThrow(/different external reference/);

    const c = s.createCheckout({ price_id: "price_pro", customer_reference: "u1", customer_email: "buyer@example.com" });
    expect(s.checkEntitlement({ customer_reference: "u1", feature: "exports" }).allowed).toBe(false);
    const paid = s.pay(c.id, pay);
    expect(s.checkEntitlement({ customer_reference: "u1", feature: "exports" }).allowed).toBe(true);
    expect(s.customerEntitlements("u1").data.map((d) => d.feature)).toEqual(["exports"]);
    s.refund(paid.order_id!, { amount: 1000, reason: "r" });
    expect(s.checkEntitlement({ customer_reference: "u1", feature: "exports" }).allowed).toBe(false);
  });

  it("counts a usage event once and refuses the same id with different values", () => {
    const s = new Sandbox();
    const c = s.upsertCustomer({ external_reference: "u1", email: "u@example.com" });
    const e = { meter: "api_calls", event_id: "e1", customer_id: c.id, quantity: 2 };
    expect(s.recordUsage([e, e])).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(() => s.recordUsage([{ ...e, quantity: 3 }])).toThrow(/different values/);
    expect(s.usageTotal(c.id, "api_calls").total).toBe(2);
  });
});
