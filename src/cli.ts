#!/usr/bin/env node
// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright 2026 Wareed

import { parseArgs } from "node:util";

import { startServer } from "./server.js";
import { Sandbox, TEST_CARDS, TEST_WALLETS } from "./simulator.js";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "4242" },
    webhook: { type: "string", multiple: true },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  process.stdout.write(`manteq-sandbox [--port 4242] [--webhook http://localhost:3000/api/webhooks/manteq]

Runs a local Manteq test-mode simulator. Point an SDK at the printed URL with a mq_test_ key.
Webhooks are signed with the printed secret and posted to each --webhook URL (localhost only).
`);
  process.exit(0);
}

const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write("--port must be a number between 1 and 65535.\n");
  process.exit(2);
}

const sandbox = new Sandbox({ baseUrl: `http://127.0.0.1:${port}`, startAt: Date.now() });
for (const url of values.webhook ?? []) sandbox.addWebhookEndpoint(url);
const { url } = await startServer(sandbox, port);

process.stdout.write(`Manteq sandbox listening on ${url}
Webhook signing secret: ${sandbox.webhookSecret}
Test cards:
${Object.entries(TEST_CARDS).map(([n, c]) => `  ${n}  ${c.label}`).join("\n")}
Test wallets:
${Object.entries(TEST_WALLETS).map(([n, w]) => `  ${n}  ${w.label}`).join("\n")}
`);

// The simulator clock follows the wall clock while the CLI is up, so checkouts
// expire and webhook retries come due as they would in test mode.
let last = Date.now();
setInterval(() => {
  const now = Date.now();
  sandbox.advance(Math.max(0, now - last));
  last = now;
  void sandbox.deliverWebhooks();
}, 1000);
