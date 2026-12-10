# @manteq/sandbox

Run Manteq's test mode on your machine. The sandbox speaks the same `/api/v1` paths as the Manteq API, so the official SDKs work against it unchanged, and it signs webhooks the same way production does. Nothing leaves your machine and no money moves.

```sh
npx @manteq/sandbox --port 4242 --webhook http://localhost:3000/api/webhooks/manteq
```

```ts
import { Manteq } from "@manteq/sdk";

const manteq = new Manteq({ apiKey: "mq_test_local", baseUrl: "http://127.0.0.1:4242" });
const checkout = await manteq.checkouts.create({ amount: 25000, currency: "EGP", description: "Course" });
```

Use the webhook signing secret the CLI prints to verify deliveries.

## What it simulates

- Customers by external reference (`/api/v1/customers`), with the same create, link and conflict rules as the API
- Prices that grant features when paid (`POST /api/v1/sandbox/prices`), entitlement checks, and revocation on full refund or a lost dispute
- Usage events counted once per `event_id`, and portal sessions
- Checkouts by amount or `price_id`, card and wallet payments, 3D Secure challenges, expiry
- Subscriptions from prices with an `interval` (`month` or `year`): renewals on the virtual clock, declined renewals (`POST /api/v1/sandbox/subscriptions/:id/renewal-outcome` with `{ "outcome": "failed" }`) that go past due, retry daily and end after the third decline, cancel at period end, resume, and the `subscription.*` events
- Seats on a subscription (`GET`, `POST /api/v1/subscriptions/:id/seats`, `DELETE /api/v1/subscriptions/:id/seats/:seat_id`), at most `quantity` held at once, released when the subscription ends
- Orders, partial and full refunds
- Disputes (`POST /api/v1/sandbox/orders/:id/dispute`, `POST /api/v1/sandbox/disputes/:id/resolve`)
- Payouts (`POST /api/v1/sandbox/payouts`)
- A virtual clock (`POST /api/v1/sandbox/clock/advance` with `{ "seconds": 3600 }`)
- Signed webhooks with retries at 5 s, 30 s, 2 min, 10 min and 1 h, delivered to localhost only
- `Idempotency-Key` replay and conflict detection

## Test instruments

| Number | Result |
| --- | --- |
| 4242 4242 4242 4242 | Visa, succeeds |
| 5555 5555 5555 4444 | Mastercard, succeeds |
| 5078 0312 3456 7007 | Meeza, succeeds |
| 4000 0000 0000 0002 | Declined |
| 4000 0000 0000 9995 | Insufficient funds |
| 4000 0000 0000 0069 | Expired card |
| 4000 0000 0000 3220 | 3D Secure challenge |
| Wallet 01000000000 | Succeeds |
| Wallet 01000000001 | Declined |
| Wallet 01000000002 | Insufficient balance |

Any other card number is refused, so real card data is never accepted.

## Safety

- Binds to 127.0.0.1 only.
- Accepts `mq_test_` keys and refuses `mq_live_` keys.
- Request bodies are capped at 64 KB.

In code, `new Sandbox()` gives you the same simulator without HTTP, with deterministic ids for snapshot tests.

License: FSL-1.1-ALv2. Each version becomes Apache-2.0 two years after release.
