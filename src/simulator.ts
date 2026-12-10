// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Wareed

import { signWebhook } from "./signature.js";

// A local, deterministic stand-in for Manteq's test mode. Everything here is
// synthetic: no card data leaves the process, no money moves, and identifiers
// come from counters so the same script produces the same ids every run.

export type CheckoutStatus = "open" | "pending" | "succeeded" | "failed" | "expired";
export type Method = "card" | "wallet" | "apple_pay" | "google_pay";
export type Outcome = "succeeded" | "failed" | "challenge" | "insufficient_funds" | "expired_card";

export type Checkout = {
  id: string;
  object: "checkout";
  url: string;
  status: CheckoutStatus;
  amount: number;
  currency: string;
  description: string | null;
  customer_email: string | null;
  metadata: Record<string, string>;
  seller_of_record: string;
  simulated: true;
  processor: "manteq_simulator";
  simulated_payment_methods: Method[];
  legal: {
    seller_of_record_name: string;
    disclosure_template: { en: string; ar: string };
    statement_descriptor: string | null;
    buyer_terms_url: string;
    refund_policy_url: string;
    privacy_url: string;
    buyer_terms_version: string;
  };
  tax: null;
  failure_reason: string | null;
  order_id: string | null;
  price_id: string | null;
  quantity: number;
  subscription_id: string | null;
  customer_reference: string | null;
  created_at: string;
  expires_at: string;
};

export type Order = {
  id: string;
  object: "order";
  checkout_id: string;
  status: "paid" | "partially_refunded" | "refunded";
  amount: number;
  refunded: number;
  currency: string;
  payment_method: Method;
  customer: { id: string | null; email: string; name: string };
  dispute: { id: string; status: "open" | "won" | "lost" } | null;
  metadata: Record<string, string>;
  created_at: string;
};

export type Refund = {
  id: string;
  object: "refund";
  order_id: string;
  amount: number;
  currency: string;
  tax: number;
  reason: string;
  status: "succeeded";
  source: "api";
  credit_note_id: null;
  created_at: string;
};

export type Dispute = { id: string; object: "dispute"; order_id: string; amount: number; currency: string; status: "open" | "won" | "lost"; created_at: string };
export type Payout = { id: string; object: "payout"; amount: number; currency: string; status: "paid" | "failed"; failure_reason: string | null; created_at: string };

export type Customer = { id: string; object: "customer"; email: string; name: string | null; external_reference: string | null; created_at: string; deleted?: true; deleted_at?: string };
export type Interval = "month" | "year";
export type Price = { id: string; object: "price"; amount: number; currency: string; description: string | null; features: string[]; interval: Interval | null };

export type SubscriptionStatus = "active" | "past_due" | "canceled";
export type Subscription = {
  id: string;
  object: "subscription";
  mode: "test";
  status: SubscriptionStatus;
  customer: { id: string; email: string; name: string | null };
  description: string | null;
  amount: number;
  currency: string;
  interval: Interval;
  interval_count: 1;
  price_id: string;
  quantity: number;
  unit_amount: number;
  current_period_start: string;
  current_period_end: string;
  next_billing_at: string | null;
  cancel_at_period_end: boolean;
  canceled_at: string | null;
  ended_at: string | null;
  checkout_id: string;
  created_at: string;
};
export type Seat = { id: string; object: "seat"; subscription_id: string; assignee: string; assigned_at: string; released_at: string | null };

export type SandboxEvent = { id: string; type: string; created_at: string; data: Record<string, unknown> };

export type Delivery = {
  id: string;
  eventId: string;
  endpoint: string;
  attempts: number;
  status: "pending" | "succeeded" | "failed";
  nextAttemptAt: number;
  lastError: string | null;
};

type Grant = { customerId: string; feature: string; orderId: string; subscriptionId: string | null; revoked: boolean };

export class SandboxError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

// Test instruments. The numbers match Manteq's hosted simulator.
export const TEST_CARDS: Readonly<Record<string, { label: string; outcome: Outcome }>> = {
  "4242424242424242": { label: "Visa, succeeds", outcome: "succeeded" },
  "5555555555554444": { label: "Mastercard, succeeds", outcome: "succeeded" },
  "5078031234567007": { label: "Meeza, succeeds", outcome: "succeeded" },
  "4000000000000002": { label: "Declined", outcome: "failed" },
  "4000000000009995": { label: "Insufficient funds", outcome: "insufficient_funds" },
  "4000000000000069": { label: "Expired card", outcome: "expired_card" },
  "4000000000003220": { label: "3D Secure challenge", outcome: "challenge" },
};

export const TEST_WALLETS: Readonly<Record<string, { label: string; outcome: Outcome }>> = {
  "01000000000": { label: "Wallet, succeeds", outcome: "succeeded" },
  "01000000001": { label: "Wallet, declined", outcome: "failed" },
  "01000000002": { label: "Wallet, insufficient balance", outcome: "insufficient_funds" },
};

const FAILURE_REASONS: Record<Exclude<Outcome, "succeeded" | "challenge">, string> = {
  failed: "The payment was declined.",
  insufficient_funds: "Insufficient funds.",
  expired_card: "The card has expired.",
};

const RETRY_SECONDS = [5, 30, 120, 600, 3600];
// A declined renewal is retried daily; the third decline in a period ends the subscription.
const RENEWAL_RETRY_MS = 24 * 3600 * 1000;
const MAX_RENEWAL_ATTEMPTS = 3;
const LIVE_STATUSES: readonly SubscriptionStatus[] = ["active", "past_due"];
const MAX_QUANTITY = 10_000;
const CHECKOUT_TTL_MS = 24 * 3600 * 1000;
const CURRENCIES = new Set(["EGP", "USD", "EUR", "SAR", "AED"]);

export type SandboxOptions = {
  baseUrl?: string;
  startAt?: number;
  webhookSecret?: string;
  fetch?: typeof fetch;
};

export class Sandbox {
  readonly baseUrl: string;
  private clock: number;
  private seq = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly checkouts = new Map<string, Checkout>();
  private readonly orders = new Map<string, Order>();
  private readonly refunds = new Map<string, Refund>();
  private readonly disputes = new Map<string, Dispute>();
  private readonly payouts = new Map<string, Payout>();
  private readonly customers = new Map<string, Customer>();
  private readonly prices = new Map<string, Price>();
  // Feature grants from paid orders, revoked by a full refund or a lost dispute.
  // A subscription's grants follow the subscription instead and end when it ends.
  private readonly grants: Grant[] = [];
  private readonly subscriptions = new Map<string, Subscription & { failures: number; renewalOutcome: "succeeded" | "failed"; retryAt: number | null }>();
  private readonly seats = new Map<string, Seat>();
  private readonly usageEvents = new Map<string, { customerId: string; meter: string; quantity: number }>();
  private readonly eventLog: SandboxEvent[] = [];
  private readonly deliveries: Delivery[] = [];
  private readonly endpoints = new Set<string>();
  private readonly idempotency = new Map<string, { fingerprint: string; result: unknown }>();
  private delivering: Promise<number> | null = null;
  readonly webhookSecret: string;

  constructor(options: SandboxOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "http://localhost:4242").replace(/\/$/, "");
    this.clock = options.startAt ?? Date.UTC(2026, 0, 1);
    this.webhookSecret = options.webhookSecret ?? "whsec_" + Buffer.from("manteq-sandbox-signing-key-0001").toString("base64");
    this.fetchImpl = options.fetch ?? fetch;
  }

  now() {
    return this.clock;
  }

  advance(ms: number) {
    if (!Number.isSafeInteger(ms) || ms < 0) throw new SandboxError(400, "invalid_request", "Advance by a non-negative whole number of milliseconds.");
    this.clock += ms;
    for (const c of this.checkouts.values()) {
      if ((c.status === "open" || c.status === "pending") && Date.parse(c.expires_at) <= this.clock) {
        c.status = "expired";
        this.emit("checkout.updated", { id: c.id, status: "expired" });
      }
    }
    for (const sub of this.subscriptions.values()) this.renew(sub);
    return this.clock;
  }

  private iso() {
    return new Date(this.clock).toISOString();
  }

  private id(prefix: string) {
    this.seq += 1;
    return `${prefix}_sbx${String(this.seq).padStart(8, "0")}`;
  }

  // Replays the first result for a repeated Idempotency-Key with the same request.
  idempotent<T>(key: string | undefined, fingerprint: string, run: () => T): T {
    if (!key) return run();
    const seen = this.idempotency.get(key);
    if (seen) {
      if (seen.fingerprint !== fingerprint) throw new SandboxError(409, "idempotency_conflict", "This Idempotency-Key was used with a different request.");
      return seen.result as T;
    }
    const result = run();
    this.idempotency.set(key, { fingerprint, result });
    return result;
  }

  addWebhookEndpoint(url: string) {
    const parsed = new URL(url);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
      throw new SandboxError(400, "invalid_request", "The sandbox only delivers webhooks to localhost.");
    }
    this.endpoints.add(parsed.href);
  }

  // Prices let checkout sell by price_id and grant features when paid.
  // A price with an interval sells a subscription that renews on the virtual clock.
  addPrice(input: { id: string; amount: number; currency: string; description?: string; features?: string[]; interval?: Interval | null }) {
    if (!/^price_[\w-]{1,60}$/.test(input.id)) throw new SandboxError(400, "invalid_request", "Price ids look like price_pro.");
    if (input.interval != null && input.interval !== "month" && input.interval !== "year") throw new SandboxError(400, "invalid_request", "interval must be month or year.");
    const price: Price = { id: input.id, object: "price", amount: input.amount, currency: String(input.currency ?? "").toUpperCase(), description: input.description ?? null, features: [...new Set(input.features ?? [])], interval: input.interval ?? null };
    if (!CURRENCIES.has(price.currency) || !Number.isSafeInteger(price.amount) || price.amount < 100) throw new SandboxError(400, "invalid_request", "A price needs an amount of at least 100 minor units and a supported currency.");
    this.prices.set(price.id, price);
    return structuredClone(price);
  }

  createCheckout(input: { amount?: number; currency?: string; price_id?: string; quantity?: number; description?: string; customer_email?: string; customer_reference?: string; metadata?: Record<string, string> }) {
    const quantity = input.quantity ?? 1;
    if (input.price_id !== undefined) {
      const price = this.prices.get(input.price_id);
      if (!price) throw new SandboxError(404, "not_found", "Price not found. Add it with POST /api/v1/sandbox/prices.");
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) throw new SandboxError(400, "invalid_request", `quantity must be a whole number from 1 to ${MAX_QUANTITY}.`);
      if (price.interval && !input.customer_reference?.trim()) throw new SandboxError(400, "customer_required", "A subscription checkout needs customer_reference.");
      input = { ...input, amount: price.amount * quantity, currency: price.currency, description: input.description ?? price.description ?? undefined };
    } else if (input.quantity !== undefined) {
      throw new SandboxError(400, "invalid_request", "quantity needs a price_id.");
    }
    const amount = input.amount ?? Number.NaN;
    if (!Number.isSafeInteger(amount) || amount < 100 || amount > 100_000_000) {
      throw new SandboxError(400, "invalid_request", "amount must be a whole number of minor units between 100 and 100000000.");
    }
    const currency = String(input.currency ?? "").toUpperCase();
    if (!CURRENCIES.has(currency)) throw new SandboxError(400, "invalid_request", `currency must be one of ${[...CURRENCIES].join(", ")}.`);
    const id = this.id("chk");
    const checkout: Checkout = {
      id,
      object: "checkout",
      url: `${this.baseUrl}/pay/${id}`,
      status: "open",
      amount,
      currency,
      description: input.description?.slice(0, 200) ?? null,
      customer_email: input.customer_email?.trim().toLowerCase() || null,
      metadata: { ...(input.metadata ?? {}) },
      seller_of_record: "Sandbox Seller",
      simulated: true,
      processor: "manteq_simulator",
      simulated_payment_methods: ["card", "wallet", "apple_pay", "google_pay"],
      legal: {
        seller_of_record_name: "Sandbox Seller",
        disclosure_template: { en: "Simulated payment. No money moves.", ar: "دفع تجريبي. لا تنتقل أي أموال." },
        statement_descriptor: null,
        buyer_terms_url: `${this.baseUrl}/legal/buyer-terms`,
        refund_policy_url: `${this.baseUrl}/legal/refunds`,
        privacy_url: `${this.baseUrl}/legal/privacy`,
        buyer_terms_version: "sandbox",
      },
      tax: null,
      failure_reason: null,
      order_id: null,
      price_id: input.price_id ?? null,
      quantity,
      subscription_id: null,
      customer_reference: input.customer_reference?.trim() || null,
      created_at: this.iso(),
      expires_at: new Date(this.clock + CHECKOUT_TTL_MS).toISOString(),
    };
    this.checkouts.set(id, checkout);
    this.emit("checkout.created", { id, amount: checkout.amount, currency });
    return structuredClone(checkout);
  }

  getCheckout(id: string) {
    const c = this.checkouts.get(id);
    if (!c) throw new SandboxError(404, "not_found", "Checkout not found.");
    return structuredClone(c);
  }

  pay(id: string, input: { customer_email: string; customer_name: string; buyer_terms_accepted: boolean; method?: Method; card_number?: string; wallet_number?: string; test_outcome?: "succeeded" | "failed" }) {
    const c = this.checkouts.get(id);
    if (!c) throw new SandboxError(404, "not_found", "Checkout not found.");
    if (input.buyer_terms_accepted !== true) throw new SandboxError(400, "terms_required", "The buyer must accept the terms.");
    if (c.status === "succeeded") throw new SandboxError(409, "already_paid", "This checkout is already paid.");
    if (c.status === "expired" || c.status === "failed") throw new SandboxError(409, c.status, `This checkout is ${c.status}.`);
    const email = String(input.customer_email ?? "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new SandboxError(400, "invalid_request", "customer_email is not valid.");
    const method = input.method ?? "card";
    const outcome = this.outcomeFor(method, input);
    c.customer_email = email;
    if (outcome === "challenge") {
      c.status = "pending";
      this.emit("checkout.updated", { id, status: "pending" });
      return { ...structuredClone(c), next_action: { type: "challenge", url: `${this.baseUrl}/pay/${id}/challenge` } };
    }
    return { ...this.settle(c, outcome, method, input.customer_name), next_action: null };
  }

  // Completes a pending 3D Secure challenge.
  completeChallenge(id: string, passed: boolean) {
    const c = this.checkouts.get(id);
    if (!c || c.status !== "pending") throw new SandboxError(409, "no_challenge", "This checkout has no challenge in progress.");
    return this.settle(c, passed ? "succeeded" : "failed", "card", "Sandbox Buyer");
  }

  private outcomeFor(method: Method, input: { card_number?: string; wallet_number?: string; test_outcome?: "succeeded" | "failed" }): Outcome {
    if (method === "card") {
      const digits = String(input.card_number ?? "").replace(/\D/g, "");
      if (digits) {
        const card = TEST_CARDS[digits];
        if (!card) throw new SandboxError(400, "invalid_card", "Use one of the sandbox test cards. Real card numbers are refused.");
        return card.outcome;
      }
    }
    if (method === "wallet" && input.wallet_number) {
      const wallet = TEST_WALLETS[input.wallet_number.replace(/\D/g, "")];
      if (!wallet) throw new SandboxError(400, "invalid_wallet", "Use one of the sandbox test wallet numbers.");
      return wallet.outcome;
    }
    return input.test_outcome ?? "succeeded";
  }

  private settle(c: Checkout, outcome: Exclude<Outcome, "challenge">, method: Method, name: string) {
    if (outcome !== "succeeded") {
      c.status = "failed";
      c.failure_reason = FAILURE_REASONS[outcome];
      this.emit("checkout.updated", { id: c.id, status: "failed", failure_reason: c.failure_reason });
      return structuredClone(c);
    }
    const customer = c.customer_reference
      ? this.upsertCustomer({ external_reference: c.customer_reference, email: c.customer_email!, name: name || null }, true)
      : [...this.customers.values()].find((x) => x.email === c.customer_email) ?? null;
    const orderId = this.id("ord");
    const order: Order = {
      id: orderId,
      object: "order",
      checkout_id: c.id,
      status: "paid",
      amount: c.amount,
      refunded: 0,
      currency: c.currency,
      payment_method: method,
      customer: { id: customer?.id ?? null, email: c.customer_email!, name: String(name ?? "").slice(0, 120) },
      dispute: null,
      metadata: { ...c.metadata },
      created_at: this.iso(),
    };
    this.orders.set(orderId, order);
    const price = c.price_id ? this.prices.get(c.price_id) : undefined;
    const sub = customer && price?.interval ? this.startSubscription(c, price, customer) : null;
    if (customer && price) {
      for (const feature of price.features) this.grants.push({ customerId: customer.id, feature, orderId, subscriptionId: sub?.id ?? null, revoked: false });
    }
    c.status = "succeeded";
    c.order_id = orderId;
    c.subscription_id = sub?.id ?? null;
    this.emit("checkout.updated", { id: c.id, status: "succeeded", order_id: orderId });
    this.emit("order.paid", { id: orderId, checkout_id: c.id, amount: order.amount, currency: order.currency, payment_method: method, customer: { id: order.customer.id, email: order.customer.email }, metadata: order.metadata, ...(sub ? { subscription_id: sub.id } : {}) });
    if (sub) {
      this.emit("subscription.created", { id: sub.id, customer_id: sub.customer.id, price_id: sub.price_id, quantity: sub.quantity });
      this.emit("subscription.activated", { id: sub.id, customer_id: sub.customer.id, current_period_end: sub.current_period_end });
    }
    return structuredClone(c);
  }

  listOrders() {
    return [...this.orders.values()].map((o) => structuredClone(o)).reverse();
  }

  getOrder(id: string) {
    const o = this.orders.get(id);
    if (!o) throw new SandboxError(404, "not_found", "Order not found.");
    return structuredClone(o);
  }

  refund(orderId: string, input: { amount: number; reason: string }) {
    const o = this.orders.get(orderId);
    if (!o) throw new SandboxError(404, "not_found", "Order not found.");
    if (o.dispute?.status === "open") throw new SandboxError(409, "dispute_open", "Refunds wait until the dispute is resolved.");
    const remaining = o.amount - o.refunded;
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || input.amount > remaining) {
      throw new SandboxError(400, "refund_too_large", `Refund between 1 and ${remaining}.`);
    }
    const reason = String(input.reason ?? "").trim().slice(0, 500);
    if (!reason) throw new SandboxError(400, "invalid_request", "reason is required.");
    const refund: Refund = { id: this.id("re"), object: "refund", order_id: o.id, amount: input.amount, tax: 0, currency: o.currency, reason, status: "succeeded", source: "api", credit_note_id: null, created_at: this.iso() };
    this.refunds.set(refund.id, refund);
    o.refunded += input.amount;
    o.status = o.refunded === o.amount ? "refunded" : "partially_refunded";
    if (o.status === "refunded") this.revokeGrants(o.id);
    this.emit("order.refunded", { id: o.id, refund_id: refund.id, amount: refund.amount, refunded_total: o.refunded, currency: o.currency });
    return { ...structuredClone(refund), refunded_total: o.refunded, remaining: o.amount - o.refunded };
  }

  listRefunds(orderId: string) {
    const o = this.getOrder(orderId);
    const data = [...this.refunds.values()].filter((r) => r.order_id === orderId).map((r) => structuredClone(r));
    return { object: "list" as const, data, refunded_total: o.refunded, remaining: o.amount - o.refunded };
  }

  openDispute(orderId: string) {
    const o = this.orders.get(orderId);
    if (!o) throw new SandboxError(404, "not_found", "Order not found.");
    if (o.dispute) throw new SandboxError(409, "dispute_exists", "This order already has a dispute.");
    const d: Dispute = { id: this.id("dp"), object: "dispute", order_id: o.id, amount: o.amount - o.refunded, currency: o.currency, status: "open", created_at: this.iso() };
    this.disputes.set(d.id, d);
    o.dispute = { id: d.id, status: "open" };
    this.emit("dispute.opened", { id: d.id, order_id: o.id, amount: d.amount, currency: d.currency });
    return structuredClone(d);
  }

  resolveDispute(id: string, outcome: "won" | "lost") {
    const d = this.disputes.get(id);
    if (!d) throw new SandboxError(404, "not_found", "Dispute not found.");
    if (d.status !== "open") throw new SandboxError(409, "dispute_closed", "This dispute is already resolved.");
    if (outcome !== "won" && outcome !== "lost") throw new SandboxError(400, "invalid_request", "outcome must be won or lost.");
    d.status = outcome;
    const o = this.orders.get(d.order_id)!;
    o.dispute = { id: d.id, status: outcome };
    if (outcome === "lost") this.revokeGrants(o.id);
    this.emit("dispute.resolved", { id: d.id, order_id: o.id, outcome });
    return structuredClone(d);
  }

  simulatePayout(input: { amount: number; currency: string; outcome?: "paid" | "failed" }) {
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0) throw new SandboxError(400, "invalid_request", "amount must be a positive whole number of minor units.");
    const currency = String(input.currency ?? "").toUpperCase();
    if (!CURRENCIES.has(currency)) throw new SandboxError(400, "invalid_request", "Unsupported currency.");
    const failed = input.outcome === "failed";
    const p: Payout = { id: this.id("po"), object: "payout", amount: input.amount, currency, status: failed ? "failed" : "paid", failure_reason: failed ? "The bank returned the transfer." : null, created_at: this.iso() };
    this.payouts.set(p.id, p);
    this.emit(failed ? "payout.failed" : "payout.paid", { id: p.id, amount: p.amount, currency, status: p.status, reason: p.failure_reason });
    return structuredClone(p);
  }

  private revokeGrants(orderId: string) {
    for (const g of this.grants) if (g.orderId === orderId && g.subscriptionId === null) g.revoked = true;
  }

  private periodEnd(from: number, interval: Interval) {
    const d = new Date(from);
    if (interval === "month") d.setUTCMonth(d.getUTCMonth() + 1);
    else d.setUTCFullYear(d.getUTCFullYear() + 1);
    return d.getTime();
  }

  private startSubscription(c: Checkout, price: Price, customer: Customer) {
    const sub = {
      id: this.id("sub"), object: "subscription" as const, mode: "test" as const, status: "active" as const,
      customer: { id: customer.id, email: customer.email, name: customer.name },
      description: c.description, amount: c.amount, currency: c.currency, interval: price.interval!, interval_count: 1 as const,
      price_id: price.id, quantity: c.quantity, unit_amount: price.amount,
      current_period_start: this.iso(), current_period_end: new Date(this.periodEnd(this.clock, price.interval!)).toISOString(),
      next_billing_at: null, cancel_at_period_end: false, canceled_at: null, ended_at: null, checkout_id: c.id, created_at: this.iso(),
      failures: 0, renewalOutcome: "succeeded" as const, retryAt: null,
    };
    this.subscriptions.set(sub.id, sub);
    return sub;
  }

  private publicSubscription(sub: Subscription & { retryAt: number | null }): Subscription {
    const live = LIVE_STATUSES.includes(sub.status);
    const next = sub.retryAt ?? Date.parse(sub.current_period_end);
    return {
      id: sub.id, object: sub.object, mode: sub.mode, status: sub.status, customer: { ...sub.customer }, description: sub.description, amount: sub.amount,
      currency: sub.currency, interval: sub.interval, interval_count: sub.interval_count, price_id: sub.price_id, quantity: sub.quantity, unit_amount: sub.unit_amount,
      current_period_start: sub.current_period_start, current_period_end: sub.current_period_end,
      next_billing_at: live && !sub.cancel_at_period_end ? new Date(next).toISOString() : null,
      cancel_at_period_end: sub.cancel_at_period_end, canceled_at: sub.canceled_at, ended_at: sub.ended_at, checkout_id: sub.checkout_id, created_at: sub.created_at,
    };
  }

  private endSubscription(sub: Subscription, reason: "canceled" | "payment_failed") {
    sub.status = "canceled";
    sub.ended_at = this.iso();
    sub.canceled_at ??= this.iso();
    for (const g of this.grants) if (g.subscriptionId === sub.id) g.revoked = true;
    for (const seat of this.seats.values()) if (seat.subscription_id === sub.id && seat.released_at === null) seat.released_at = this.iso();
    this.emit("subscription.canceled", { id: sub.id, customer_id: sub.customer.id, reason });
  }

  // Charges every period that came due while the clock moved. The outcome of
  // each charge is the one set with setRenewalOutcome (success by default).
  private renew(sub: Subscription & { failures: number; renewalOutcome: "succeeded" | "failed"; retryAt: number | null }) {
    for (let guard = 0; guard < 1000 && LIVE_STATUSES.includes(sub.status); guard += 1) {
      const due = sub.retryAt ?? Date.parse(sub.current_period_end);
      if (due > this.clock) return;
      if (sub.cancel_at_period_end) return this.endSubscription(sub, "canceled");
      if (sub.renewalOutcome === "failed") {
        sub.failures += 1;
        const first = sub.status === "active";
        sub.status = "past_due";
        if (sub.failures >= MAX_RENEWAL_ATTEMPTS) {
          this.emit("subscription.payment_failed", { id: sub.id, reason: FAILURE_REASONS.failed, decline_type: "soft", next_retry_at: null });
          return this.endSubscription(sub, "payment_failed");
        }
        sub.retryAt = due + RENEWAL_RETRY_MS;
        this.emit("subscription.payment_failed", { id: sub.id, reason: FAILURE_REASONS.failed, decline_type: "soft", next_retry_at: new Date(sub.retryAt).toISOString() });
        if (first) this.emit("subscription.past_due", { id: sub.id, customer_id: sub.customer.id });
        continue;
      }
      const periodStart = Date.parse(sub.current_period_end);
      const orderId = this.id("ord");
      this.orders.set(orderId, {
        id: orderId, object: "order", checkout_id: sub.checkout_id, status: "paid", amount: sub.amount, refunded: 0, currency: sub.currency, payment_method: "card",
        customer: { id: sub.customer.id, email: sub.customer.email, name: sub.customer.name ?? "" }, dispute: null, metadata: {}, created_at: this.iso(),
      });
      sub.status = "active";
      sub.failures = 0;
      sub.retryAt = null;
      sub.current_period_start = new Date(periodStart).toISOString();
      sub.current_period_end = new Date(this.periodEnd(periodStart, sub.interval)).toISOString();
      this.emit("order.paid", { id: orderId, checkout_id: sub.checkout_id, amount: sub.amount, currency: sub.currency, payment_method: "card", customer: { id: sub.customer.id, email: sub.customer.email }, metadata: {}, subscription_id: sub.id });
      this.emit("subscription.renewed", { id: sub.id, customer_id: sub.customer.id, current_period_end: sub.current_period_end });
    }
  }

  private findSubscription(id: string) {
    const sub = this.subscriptions.get(id);
    if (!sub) throw new SandboxError(404, "not_found", "Subscription not found.");
    return sub;
  }

  listSubscriptions(input: { customer_id?: string; status?: string; limit?: number; starting_after?: string } = {}) {
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 50) || 50));
    let rows = [...this.subscriptions.values()].reverse();
    if (input.customer_id) rows = rows.filter((s) => s.customer.id === input.customer_id);
    if (input.status) rows = rows.filter((s) => s.status === input.status);
    if (input.starting_after) rows = rows.slice(rows.findIndex((s) => s.id === input.starting_after) + 1);
    return { object: "list" as const, data: rows.slice(0, limit).map((s) => this.publicSubscription(s)), has_more: rows.length > limit };
  }

  getSubscription(id: string) {
    return this.publicSubscription(this.findSubscription(id));
  }

  cancelSubscription(id: string, atPeriodEnd = true) {
    const sub = this.findSubscription(id);
    if (!LIVE_STATUSES.includes(sub.status)) throw new SandboxError(409, "not_cancelable", "This subscription has already ended.");
    if (!atPeriodEnd) this.endSubscription(sub, "canceled");
    else if (!sub.cancel_at_period_end) {
      sub.cancel_at_period_end = true;
      sub.canceled_at = this.iso();
      this.emit("subscription.cancel_scheduled", { id: sub.id, customer_id: sub.customer.id, current_period_end: sub.current_period_end });
    }
    return this.publicSubscription(sub);
  }

  resumeSubscription(id: string) {
    const sub = this.findSubscription(id);
    if (!sub.cancel_at_period_end || !LIVE_STATUSES.includes(sub.status)) throw new SandboxError(409, "not_resumable", "Only a cancellation scheduled for the period end can be undone.");
    sub.cancel_at_period_end = false;
    sub.canceled_at = null;
    this.emit("subscription.resumed", { id: sub.id, customer_id: sub.customer.id });
    return this.publicSubscription(sub);
  }

  // Sandbox control: makes the next renewal charges succeed or decline.
  setRenewalOutcome(id: string, outcome: "succeeded" | "failed") {
    if (outcome !== "succeeded" && outcome !== "failed") throw new SandboxError(400, "invalid_request", "outcome must be succeeded or failed.");
    const sub = this.findSubscription(id);
    sub.renewalOutcome = outcome;
    return this.publicSubscription(sub);
  }

  private normalizeAssignee(raw: unknown) {
    const a = String(raw ?? "").trim().toLowerCase();
    if (!/^[a-z0-9@._+:-]{1,200}$/.test(a)) throw new SandboxError(400, "invalid_assignee", "assignee must be 1 to 200 characters: letters, digits and @._+:-");
    return a;
  }

  // Same rules as the API: at most quantity seats are held at once, and seats
  // count only while the subscription is live.
  listSeats(id: string, assignee?: string) {
    const sub = this.findSubscription(id);
    const held = [...this.seats.values()].filter((s) => s.subscription_id === id && s.released_at === null);
    const active = LIVE_STATUSES.includes(sub.status);
    const who = assignee === undefined ? undefined : this.normalizeAssignee(assignee);
    return {
      object: "seat_list" as const, subscription_id: id, quantity: sub.quantity, limit: sub.quantity, assigned: held.length,
      available: Math.max(0, sub.quantity - held.length), active,
      ...(who !== undefined ? { holds: active && held.some((s) => s.assignee === who) } : {}),
      data: held.map((s) => structuredClone(s)),
    };
  }

  assignSeat(id: string, rawAssignee: string) {
    const sub = this.findSubscription(id);
    if (!LIVE_STATUSES.includes(sub.status)) throw new SandboxError(409, "not_active", "Seats can only be assigned on a live subscription.");
    const assignee = this.normalizeAssignee(rawAssignee);
    const held = [...this.seats.values()].filter((s) => s.subscription_id === id && s.released_at === null);
    const mine = held.find((s) => s.assignee === assignee);
    if (mine) return structuredClone(mine);
    if (held.length >= sub.quantity) throw new SandboxError(409, "seats_full", `All ${sub.quantity} seats are in use.`);
    const seat: Seat = { id: this.id("seat"), object: "seat", subscription_id: id, assignee, assigned_at: this.iso(), released_at: null };
    this.seats.set(seat.id, seat);
    this.emit("subscription.seat_assigned", { subscription_id: id, seat_id: seat.id, assignee });
    return structuredClone(seat);
  }

  releaseSeat(id: string, seatId: string) {
    this.findSubscription(id);
    const seat = this.seats.get(seatId);
    if (!seat || seat.subscription_id !== id) throw new SandboxError(404, "not_found", "Seat not found.");
    if (seat.released_at === null) {
      seat.released_at = this.iso();
      this.emit("subscription.seat_released", { subscription_id: id, seat_id: seat.id, assignee: seat.assignee });
    }
    return structuredClone(seat);
  }

  // Same matching rules as the customers API: one customer per reference,
  // emails unique, and an existing customer without a reference is linked.
  upsertCustomer(input: { external_reference: string; email: string; name?: string | null }, fromCheckout = false) {
    const ref = String(input.external_reference ?? "").trim();
    const email = String(input.email ?? "").trim().toLowerCase();
    if (!ref || ref.length > 120 || ref.startsWith("cus_")) throw new SandboxError(400, "invalid_request", "external_reference must be 1 to 120 characters and not start with cus_.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new SandboxError(400, "invalid_email", "Enter a valid email address.");
    const existing = [...this.customers.values()].find((c) => c.external_reference === ref);
    if (existing) return fromCheckout ? existing : { ...structuredClone(existing), created: false, linked: false };
    const sameEmail = [...this.customers.values()].find((c) => c.email === email);
    if (sameEmail?.external_reference) {
      if (fromCheckout) return sameEmail;
      throw new SandboxError(409, "email_taken", "Another customer already uses this email with a different external reference.");
    }
    if (sameEmail) {
      sameEmail.external_reference = ref;
      if (sameEmail.name === null && input.name) sameEmail.name = input.name;
      return fromCheckout ? sameEmail : { ...structuredClone(sameEmail), created: false, linked: true };
    }
    const customer: Customer = { id: this.id("cus"), object: "customer", email, name: input.name ?? null, external_reference: ref, created_at: this.iso() };
    this.customers.set(customer.id, customer);
    return fromCheckout ? customer : { ...structuredClone(customer), created: true, linked: false };
  }

  private findCustomer(idOrRef: string) {
    return this.customers.get(idOrRef) ?? [...this.customers.values()].find((c) => c.external_reference === idOrRef) ?? null;
  }

  getCustomer(idOrRef: string) {
    const c = this.findCustomer(idOrRef);
    if (!c) throw new SandboxError(404, "not_found", "Customer not found.");
    return structuredClone(c);
  }

  updateCustomer(idOrRef: string, input: { email?: string; name?: string | null }) {
    const c = this.findCustomer(idOrRef);
    if (!c || c.deleted) throw new SandboxError(404, "not_found", "Customer not found.");
    if (input.email !== undefined) {
      const email = input.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new SandboxError(400, "invalid_email", "Enter a valid email address.");
      const other = [...this.customers.values()].find((x) => x.email === email && x.id !== c.id);
      if (other) throw new SandboxError(409, "email_taken", "Another customer already uses this email with a different external reference.");
      c.email = email;
    }
    if (input.name !== undefined) c.name = input.name;
    return structuredClone(c);
  }

  /** Same rules as the API: anonymizes the customer, refuses while a subscription is live, and is safe to repeat. */
  deleteCustomer(idOrRef: string) {
    const c = this.findCustomer(idOrRef);
    if (!c) throw new SandboxError(404, "not_found", "Customer not found.");
    if (c.deleted) return structuredClone(c);
    const subs = [...this.subscriptions.values()].filter((sub) => sub.customer.id === c.id);
    if (subs.some((sub) => LIVE_STATUSES.includes(sub.status))) {
      throw new SandboxError(409, "customer_has_live_subscriptions", "Cancel the customer's subscriptions before deleting the customer.");
    }
    Object.assign(c, { email: `deleted+${c.id}@customers.invalid`, name: null, external_reference: null, deleted: true, deleted_at: new Date(this.clock).toISOString() });
    for (const sub of subs) sub.customer.email = c.email;
    this.emit("customer.deleted", { id: c.id, object: "customer", deleted: true });
    return structuredClone(c);
  }

  portalSession(customerId: string) {
    if (!this.customers.has(customerId)) throw new SandboxError(404, "not_found", "Customer not found.");
    return { object: "customer_portal_session", url: `${this.baseUrl}/portal/${customerId}`, expires_at: new Date(this.clock + 3600_000).toISOString() };
  }

  checkEntitlement(input: { customer_id?: string; customer_reference?: string; feature: string }) {
    const c = this.findCustomer(input.customer_id ?? input.customer_reference ?? "");
    const grant = c ? this.liveGrants(c.id).find((g) => g.feature === input.feature) : undefined;
    return {
      object: "entitlement_check", customer_id: c?.id ?? null, customer_reference: c?.external_reference ?? input.customer_reference ?? null,
      evaluated_at: this.iso(), feature: input.feature, allowed: !!grant, ...this.grantSource(grant),
    };
  }

  customerEntitlements(idOrRef: string) {
    const c = this.findCustomer(idOrRef);
    const byFeature = new Map<string, Grant>();
    for (const g of c ? this.liveGrants(c.id) : []) if (!byFeature.has(g.feature)) byFeature.set(g.feature, g);
    return {
      object: "customer_entitlements", customer_id: c?.id ?? null, customer_reference: c?.external_reference ?? null, evaluated_at: this.iso(),
      data: [...byFeature.keys()].sort().map((feature) => ({ feature, allowed: true, ...this.grantSource(byFeature.get(feature)) })),
    };
  }

  // A one-off purchase outranks a subscription grant: it does not lapse.
  private liveGrants(customerId: string) {
    return this.grants.filter((g) => g.customerId === customerId && !g.revoked).sort((a, b) => Number(a.subscriptionId !== null) - Number(b.subscriptionId !== null));
  }

  private grantSource(grant: Grant | undefined) {
    if (!grant) return { source: "none", limit: null, expires_at: null, subscription_id: null, status: "none" };
    if (grant.subscriptionId === null) return { source: "purchase", limit: null, expires_at: null, subscription_id: null, status: "active" };
    const sub = this.subscriptions.get(grant.subscriptionId)!;
    return { source: "subscription", limit: null, expires_at: sub.cancel_at_period_end ? sub.current_period_end : null, subscription_id: sub.id, status: sub.status };
  }

  // Usage is recorded once per event_id; a repeat with different values is a conflict.
  recordUsage(events: { meter: string; event_id: string; customer_id: string; quantity: number }[]) {
    if (!Array.isArray(events) || !events.length || events.length > 1000) throw new SandboxError(400, "invalid_request", "Send 1 to 1000 events.");
    let accepted = 0;
    let duplicates = 0;
    for (const e of events) {
      if (!this.customers.has(e.customer_id)) throw new SandboxError(404, "not_found", "Customer not found.");
      if (typeof e.quantity !== "number" || !Number.isFinite(e.quantity) || e.quantity < 0) throw new SandboxError(400, "invalid_request", "quantity must be a non-negative number.");
      const seen = this.usageEvents.get(e.event_id);
      if (seen) {
        if (seen.customerId !== e.customer_id || seen.meter !== e.meter || seen.quantity !== e.quantity) throw new SandboxError(409, "event_conflict", "This event_id was recorded with different values.");
        duplicates += 1;
        continue;
      }
      this.usageEvents.set(e.event_id, { customerId: e.customer_id, meter: e.meter, quantity: e.quantity });
      accepted += 1;
    }
    return { object: "meter_event_batch", accepted, duplicates };
  }

  usageTotal(customerId: string, meter: string) {
    let total = 0;
    for (const e of this.usageEvents.values()) if (e.customerId === customerId && e.meter === meter) total += e.quantity;
    return { object: "usage", customer_id: customerId, meter, total };
  }

  events(limit = 100) {
    return this.eventLog.slice(-Math.max(1, Math.min(1000, limit))).reverse().map((e) => structuredClone(e));
  }

  private emit(type: string, data: Record<string, unknown>) {
    const event: SandboxEvent = { id: this.id("evt"), type, created_at: this.iso(), data };
    this.eventLog.push(event);
    for (const endpoint of this.endpoints) {
      this.deliveries.push({ id: this.id("whd"), eventId: event.id, endpoint, attempts: 0, status: "pending", nextAttemptAt: this.clock, lastError: null });
    }
  }

  pendingDeliveries() {
    return this.deliveries.filter((d) => d.status === "pending").map((d) => ({ ...d }));
  }

  // Signed body and headers for an event, exactly as it would be posted.
  signedPayload(eventId: string) {
    const event = this.eventLog.find((e) => e.id === eventId);
    if (!event) throw new SandboxError(404, "not_found", "Event not found.");
    const body = JSON.stringify({ id: event.id, type: event.type, created_at: event.created_at, data: event.data });
    return { body, headers: { ...signWebhook(this.webhookSecret, event.id, Math.floor(this.clock / 1000), body), "content-type": "application/json" } };
  }

  // Posts due deliveries in event order. Failed attempts back off and stop after five tries.
  // Overlapping calls share one run so a slow endpoint never receives a delivery twice.
  deliverWebhooks(): Promise<number> {
    this.delivering ??= this.runDeliveries().finally(() => { this.delivering = null; });
    return this.delivering;
  }

  private async runDeliveries() {
    let delivered = 0;
    for (const d of this.deliveries) {
      if (d.status !== "pending" || d.nextAttemptAt > this.clock) continue;
      const { body, headers } = this.signedPayload(d.eventId);
      d.attempts += 1;
      try {
        const res = await this.fetchImpl(d.endpoint, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(10_000) });
        if (res.ok) {
          d.status = "succeeded";
          d.lastError = null;
          delivered += 1;
          continue;
        }
        d.lastError = `HTTP ${res.status}`;
      } catch (err) {
        d.lastError = err instanceof Error ? err.message.slice(0, 200) : "Request failed";
      }
      const wait = RETRY_SECONDS[d.attempts - 1];
      if (wait === undefined) d.status = "failed";
      else d.nextAttemptAt = this.clock + wait * 1000;
    }
    return delivered;
  }
}
