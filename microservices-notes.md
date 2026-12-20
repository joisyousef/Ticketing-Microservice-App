# Microservices Quick-Revisit Notes

Reference notes from building **Ticketing**, an event-driven microservices marketplace (Node.js, TypeScript, Express, MongoDB, NATS Streaming, Next.js, Kubernetes). Use them to refresh the key ideas fast: what each piece does, why it is built that way, and what broke along the way.

Last updated: 2026-12-20

## Contents

1. [System at a glance](#1-system-at-a-glance)
2. [Services and routes](#2-services-and-routes)
3. [Events and the order lifecycle](#3-events-and-the-order-lifecycle)
4. [Design principles](#4-design-principles)
5. [NATS Streaming concepts](#5-nats-streaming-concepts)
6. [Code patterns (OOP and design patterns)](#6-code-patterns-oop-and-design-patterns)
7. [Error handling](#7-error-handling)
8. [Authentication flow](#8-authentication-flow)
9. [Data modelling and concurrency](#9-data-modelling-and-concurrency)
10. [Testing](#10-testing)
11. [Shared library (`common`)](#11-shared-library-common)
12. [Docker images](#12-docker-images)
13. [Kubernetes and ingress](#13-kubernetes-and-ingress)
14. [Local dev workflow](#14-local-dev-workflow)
15. [CI/CD and GitOps](#15-cicd-and-gitops)
16. [Production hardening checklist](#16-production-hardening-checklist)
17. [Troubleshooting log](#17-troubleshooting-log)
18. [Interview talking points](#18-interview-talking-points)
19. [Glossary](#19-glossary)

---

## 1. System at a glance

Users sign up, list tickets, reserve them by creating orders, and pay with Stripe. Unpaid orders expire and release their tickets. Services never call each other directly; they publish and listen to events.

```mermaid
flowchart LR
    Browser --> Ingress[ingress-nginx]
    Ingress --> Client[client<br/>Next.js]
    Ingress --> Auth[auth]
    Ingress --> Tickets[tickets]
    Ingress --> Orders[orders]
    Ingress --> Payments[payments]

    Auth --- AuthDB[(MongoDB)]
    Tickets --- TicketsDB[(MongoDB)]
    Orders --- OrdersDB[(MongoDB)]
    Payments --- PaymentsDB[(MongoDB)]
    Expiration[expiration] --- Redis[(Redis)]

    Tickets <--> NATS{{NATS Streaming}}
    Orders <--> NATS
    Payments <--> NATS
    Expiration <--> NATS
```

Repository layout:

```
.
├── auth/ tickets/ orders/ payments/ expiration/   # backend services (Express + TS)
├── client/                                        # Next.js frontend
├── common/                                        # shared npm package (@elsrogy-tickets/common)
├── infra/k8s/                                     # Kubernetes manifests (base + overlays)
├── nats-test/                                     # NATS publisher/listener playground
├── skaffold.yaml                                  # local dev build + deploy
├── argocd-app.yaml                                # Argo CD Application
└── .github/workflows/ci.yaml                      # CI
```

Typical service layout (tickets as the example):

```
src/
├── app.ts            # builds the Express app (no listen), used by tests
├── index.ts          # connects Mongo + NATS, then app.listen
├── nats-wrapper.ts   # singleton NATS client
├── models/           # Mongoose models
├── routes/           # one file per endpoint, with __test__/
├── events/
│   ├── listeners/
│   └── publishers/
├── __mocks__/nats-wrapper.ts
└── test/setup.ts
```

Splitting `app.ts` from `index.ts` lets Supertest import the app without opening a port or connecting to real infrastructure.

## 2. Services and routes

| Service | Responsibility | Routes (all under `/api/...`) |
|---|---|---|
| `auth` | Sign up, sign in, sign out, current user. Issues a JWT stored in a cookie session. | `users/signup`, `users/signin`, `users/signout`, `users/currentuser` |
| `tickets` | Create, read, update tickets. Locks a ticket while an order reserves it. | `tickets` (list, create), `tickets/:id` (show, update) |
| `orders` | Create and cancel orders, reserve tickets. Keeps its own replica of ticket data. | `orders` (list, create), `orders/:id` (show, delete) |
| `payments` | Charges orders through Stripe, records the payment. | `payments` (create) |
| `expiration` | Schedules a delayed job per order (Redis-backed queue) and emits an event when it fires. | none (events only) |
| `client` | Next.js app: auth pages, ticket list, order and payment pages. | pages |
| `common` | Shared npm package: errors, middlewares, event types, base publisher/listener. | none |

Each backend service listens on port 3000 inside the cluster and has its own `ClusterIP` Service (for example `auth-srv`) and, where needed, its own database Deployment and Service (for example `auth-mongo-srv`).

## 3. Events and the order lifecycle

| Event (subject) | Published by | Reacted to by |
|---|---|---|
| `ticket:created` / `ticket:updated` | tickets | orders |
| `order:created` | orders | tickets, payments, expiration |
| `order:cancelled` | orders | tickets, payments |
| `expiration:complete` | expiration | orders |
| `payment:created` | payments | orders |

```mermaid
sequenceDiagram
    participant U as User
    participant T as tickets
    participant O as orders
    participant E as expiration
    participant P as payments
    U->>T: POST /api/tickets
    T-->>O: ticket:created (orders stores a replica)
    U->>O: POST /api/orders (ticketId)
    O-->>T: order:created (ticket gets locked)
    T-->>O: ticket:updated (new version)
    O-->>E: order:created (schedule delayed job)
    O-->>P: order:created (payments stores a replica)
    U->>P: POST /api/payments (token, orderId)
    P-->>O: payment:created (order marked complete)
    E-->>O: expiration:complete (when the timer fires)
    O-->>T: order:cancelled (unless already complete, ticket unlocked)
```

Order statuses (check the exact values in `common/src/events/types/order-status.ts`): created, cancelled, awaiting payment, complete.

Rules of thumb:

- The service that **owns** the data publishes the change event. Everyone else keeps a local copy and updates it from events.
- A listener must be safe to run twice (idempotent), because delivery is at-least-once.
- A listener must only `ack` after the work succeeded.

## 4. Design principles

- **Database per service.** Each service owns its data and no one reads another service's database. Where a service needs foreign data (orders needs ticket prices), it keeps a replica updated by events.
- **Async communication by default.** Events decouple services in time: if `payments` is down, events wait and are processed when it returns.
- **Eventual consistency.** Replicas are briefly stale. Design flows so that is acceptable (for example, the ticket lock is checked in `orders`, then confirmed by `tickets`).
- **Stateless auth.** A signed JWT in a cookie lets any service identify the user without calling `auth`.
- **Shared contracts, not shared code paths.** `common` holds event shapes and middleware so a changed event fails the build in every service.
- **One consistent error format** across all services.
- **Fail loudly at startup.** If Mongo or NATS is unreachable, retry then fail, so the orchestrator can restart the pod.

## 5. NATS Streaming concepts

NATS Streaming adds persistence and replay on top of core NATS.

| Concept | Meaning |
|---|---|
| Cluster ID | The name of the streaming server cluster (`ticketing` in this project). |
| Client ID | Unique per connected client. Use the pod name in Kubernetes so replicas do not clash. |
| Subject / channel | The topic name, for example `ticket:created`. |
| Queue group | Replicas of one service join the same group, so each event goes to only one replica. |
| Durable name | The server remembers which events the group already acknowledged, so a restarted service resumes where it left off. |
| Manual ack | The listener calls `msg.ack()` after the work is done. Without an ack the server redelivers after `ackWait`. |
| `ackWait` | How long to wait for the ack before redelivering (5 seconds in this project). |
| `setDeliverAllAvailable` | Replay every stored event on first subscription (combined with a durable name, only the first time). |

Delivery guarantees: **at-least-once**, with no global ordering guarantee across different subjects. Out-of-order or duplicate events are handled with versioning (section 9) and idempotent handlers.

Operational notes:

- Monitoring endpoint is typically on port 8222 (`/streaming/channelsz?subs=1`), reachable through `kubectl port-forward`.
- Close the client on `SIGINT` and `SIGTERM` so the server drops the connection cleanly, and exit the process on `close`.
- NATS Streaming is deprecated upstream; **JetStream** is its successor if you migrate later.

Typical server Deployment arguments (check your own manifest): `-p 4222 -m 8222 -hbi 5s -hbt 5s -hbf 2 -SD -cid ticketing`.

## 6. Code patterns (OOP and design patterns)

| Pattern | Where it shows up |
|---|---|
| **Template Method** | Abstract `Listener<T>` / `Publisher<T>` define the algorithm (subscribe, parse, ack); subclasses supply `subject`, `queueGroupName`, and `onMessage`. |
| **Generics** | `Listener<T extends Event>` ties `subject` and `data` together at compile time. |
| **Singleton** | `natsWrapper` exports one shared client instance. |
| **Dependency injection** | Base classes take the NATS client through the constructor. Tests inject a fake. |
| **Factory / static builder** | `Ticket.build(attrs)` gives type-checked document creation. |
| **Chain of Responsibility** | Express middleware pipeline (`currentUser` then `requireAuth` then `validateRequest` then handler). |
| **Observer** | Publish/subscribe between services. |
| **Polymorphism** | The error handler calls `serializeErrors()` on any `CustomError` subclass. |

Generic base classes (shape):

```ts
interface Event { subject: Subjects; data: any }

abstract class Listener<T extends Event> {
  abstract subject: T["subject"];
  abstract queueGroupName: string;
  abstract onMessage(data: T["data"], msg: Message): void;
  constructor(private client: Stan) {}
  listen() { /* subscribe(subject, queueGroupName, options) then parse and call onMessage */ }
}

class TicketCreatedListener extends Listener<TicketCreatedEvent> {
  readonly subject = Subjects.TicketCreated;
  queueGroupName = "orders-service";
  async onMessage(data: TicketCreatedEvent["data"], msg: Message) {
    // do the work, then:
    msg.ack();
  }
}
```

The NATS singleton refuses use before connecting, which also makes missing mocks in tests obvious:

```ts
class NatsWrapper {
  private _client?: Stan;
  get client() {
    if (!this._client) throw new Error("Cannot access NATS client before connecting");
    return this._client;
  }
  connect(clusterId: string, clientId: string, url: string) { /* returns a Promise */ }
}
export const natsWrapper = new NatsWrapper();
```

## 7. Error handling

One abstract class gives every error a status code and a serializable shape:

```ts
export abstract class CustomError extends Error {
  abstract statusCode: number;
  constructor(message: string) { super(message); Object.setPrototypeOf(this, CustomError.prototype); }
  abstract serializeErrors(): { message: string; field?: string }[];
}
```

Subclasses: `BadRequestError`, `NotFoundError`, `NotAuthorizedError`, `RequestValidationError`, `DatabaseConnectionError`.

The error-handling middleware checks `err instanceof CustomError` and responds with `err.statusCode` and `{ errors: err.serializeErrors() }`. Anything else becomes a generic 400. Every client therefore gets the same response shape, for example `{ "errors": [{ "message": "...", "field": "email" }] }`.

Supporting pieces:

- `express-validator` rules sit in the route; a `validateRequest` middleware turns failures into `RequestValidationError`.
- `express-async-errors` lets `async` handlers `throw` and reach the error handler without `try/catch`.
- Register the error handler last, after all routes.

## 8. Authentication flow

1. **Sign up / sign in.** Validate input, look up or create the user, hash the password with a salt (the `Password` service, using Node's `crypto`), compare in constant time on sign in.
2. **Issue a JWT** signed with `JWT_KEY` (from a Kubernetes Secret), put it on `req.session.jwt` (cookie-session).
3. **`currentUser` middleware** (in `common`) verifies the JWT and sets `req.currentUser`. It does not reject anyone.
4. **`requireAuth` middleware** throws `NotAuthorizedError` when `req.currentUser` is missing.
5. **Other services** run the same two middlewares, so they trust the token without calling `auth`.

Frontend (Next.js server-side rendering): the browser cookie must be forwarded when the server renders a page. In `build-client`, on the server call the ingress controller by its cluster DNS name and forward the browser's headers:

```js
axios.create({
  baseURL: "http://ingress-nginx-controller.ingress-nginx.svc.cluster.local",
  headers: req.headers,   // carries Host and Cookie
});
```

In the browser use a relative base URL instead.

## 9. Data modelling and concurrency

- Define three types per model: the **attributes** to create, the **document** (what Mongoose returns), and the **model** (with `build`). `build()` gives compile-time checking that `new Model()` lacks.
- Transform `toJSON` so responses use `id`, not `_id`, and hide secrets such as password hashes.

**Optimistic concurrency with version numbers** keeps replicas correct when events arrive out of order:

```ts
const schema = new mongoose.Schema({ /* fields */ }, {
  optimisticConcurrency: true,
  versionKey: "version",
});

ticketSchema.statics.findByEvent = (event: { id: string; version: number }) =>
  Ticket.findOne({ _id: event.id, version: event.version - 1 });
```

A listener processes an update only if its replica is exactly one version behind. If `findByEvent` returns nothing, the listener throws and does **not** ack, so NATS redelivers the event later, after the missing earlier one has been processed.

Notes:

- On Mongoose 9, the old `mongoose-update-if-current` plugin fails with `next is not a function` (hooks no longer take `next`). Use the built-in `optimisticConcurrency` and `versionKey` instead.
- **Ticket lock:** `tickets` stores `orderId` on a reserved ticket and rejects edits while it is set. After setting or clearing it, it publishes `ticket:updated`, which bumps the version.
- **Replica models:** `orders` keeps a minimal `Ticket` (id, title, price, version); `payments` keeps a minimal `Order` (id, status, price, userId, version).

## 10. Testing

Stack: Jest (ESM mode), Supertest, `mongodb-memory-server`.

- `test/setup.ts` starts the in-memory Mongo before all tests, clears collections between tests, and stops it afterwards.
- A global `signin()` helper builds a valid session cookie (sign a JWT with a test key, base64-encode the session JSON) so route tests can authenticate without calling `auth`.
- **Mock NATS** by swapping the real module for `src/__mocks__/nats-wrapper.ts`, whose `publish` calls the callback immediately. Assert on `natsWrapper.client.publish`.
- **Mock Stripe** the same way (`__mocks__/stripe.ts`) or with `jest.spyOn`, and set a dummy `STRIPE_KEY` before importing the module.
- **Test listeners** with a fake message:

```ts
import { jest } from "@jest/globals";
const msg = { ack: jest.fn() } as unknown as Message;
await listener.onMessage(data, msg);
expect(msg.ack).toHaveBeenCalled();
```

- Run with `--runInBand` if the in-memory Mongo binary misbehaves under parallel workers.
- In ESM mode: `import { jest } from "@jest/globals"` in every file that uses `jest`, and use `jest.unstable_mockModule` for module mocks.
- Cover per route: success, validation failure, unauthenticated, not found, and "event published".
- Test the version logic explicitly: change a field between two saves and check the version increments.

## 11. Shared library (`common`)

Contents: errors, middlewares (`currentUser`, `requireAuth`, `validateRequest`, `errorHandler`), event interfaces, `Subjects` enum, `Listener` and `Publisher` base classes, `OrderStatus`.

Workflow:

1. Change code in `common`, then `npm run pub` (version bump, build with `tsc`, publish). Not `npm pub`, which is a different command and fails with `E403 cannot publish over previously published version`.
2. In each service: `npm install @elsrogy-tickets/common@latest`.
3. Pin the **exact** version in each service's `package.json`. Docker caches the `npm install` layer, so an unchanged `package.json` keeps the old library inside the image.

Build notes:

- Under `verbatimModuleSyntax`, import types with `import type { X }`. A plain import of an interface fails at runtime with `does not provide an export named X`.
- Publish compiled `.js` and `.d.ts` files only, and keep the package build output out of Git.
- Trade-off: the library gives type-safe contracts, but every change needs a publish and an update in each consumer. For a large system, consider versioning events explicitly.

## 12. Docker images

- Keep a **dev** Dockerfile (used by Skaffold, with `tsx watch` or similar) and a **prod** Dockerfile (`Dockerfile.prod`).
- Prod pattern: a dependency stage with `npm ci --omit=dev`, then a slim runtime stage that copies `node_modules` and `src`, with `--chown`.
- Run as non-root. Use a numeric user (`USER 1000:1000`) and set `runAsNonRoot` in the pod, because Kubernetes cannot verify a user given by name.
- Use a `.dockerignore` (`node_modules`, `.git`, `.env*`, tests, logs).
- Tag images with the **Git SHA**, never `latest`.
- Better still: compile with `tsc` in a build stage and run `node dist/index.js`. Running `tsx` in production works but starts slower and skips build-time type checks.
- Keep the dev and prod Node versions the same as CI (Node 22 here).

## 13. Kubernetes and ingress

- One **Deployment + Service** per app, and one per database. A Service selects pods by label; the selector and the pod template labels must match.
- Reach a Service by DNS name inside the cluster: `auth-mongo-srv:27017`.
- **Secrets** hold `JWT_KEY` and `STRIPE_KEY`, injected with `secretKeyRef`. Create them before the Deployments start, or pods fail with `CreateContainerConfigError`.
- **Pod name as NATS client ID:** pass `metadata.name` through an env var (`NATS_CLIENT_ID`) so each replica connects with a unique ID.
- **Ingress** routes by path to each Service. With regex paths you need the annotation and `pathType`:

```yaml
metadata:
  annotations:
    nginx.ingress.kubernetes.io/use-regex: "true"
spec:
  ingressClassName: nginx
  rules:
    - host: ticketing.dev
      http:
        paths:
          - path: /api/users/?(.*)
            pathType: ImplementationSpecific
            backend:
              service: { name: auth-srv, port: { number: 3000 } }
```

- The API version is `networking.k8s.io/v1` (the old `extensions/v1beta1` is gone).
- **Admission webhook rule:** ingress-nginx rejects a second Ingress with the same host and path, even in another namespace. Give each environment its own host (for example `dev.ticketing.dev`).
- **Startup race:** services can start before Mongo or NATS is ready. Retry the connection with a delay, and let the process exit if it never succeeds.

## 14. Local dev workflow

1. `minikube start` and `minikube addons enable ingress`.
2. Create the secrets (`jwt-secret`, `stripe-secret`).
3. Run `minikube tunnel` in its own terminal. On Linux the ingress gets a real external IP (not `127.0.0.1`).
4. Put that IP in `/etc/hosts` for `ticketing.dev`.
5. `skaffold dev` builds the images, deploys the manifests, and syncs source changes into the running pods.
6. Test NATS from outside the cluster with `kubectl port-forward <nats-pod> 4222:4222` and the `nats-test` publisher/listener.

Tips:

- After `minikube delete`, repeat the addon, tunnel, and hosts steps (the IP changes).
- If Skaffold shows `ImagePullBackOff`, the image name in the manifest does not match the Skaffold artifact name.
- Skaffold deletes what it deployed when it stops. Empty pods after `Ctrl+C` is normal.
- `Ctrl+Z` suspends a process but does not stop it. Use `Ctrl+C`.

## 15. CI/CD and GitOps

**CI (GitHub Actions):**

- `dorny/paths-filter` detects which service folders changed, and a matrix runs only those services' jobs.
- Jobs: test, then build the production image, scan with Trivy, push to GHCR using the built-in `GITHUB_TOKEN`, then update the image tag in the dev overlay and commit it.
- Grant only the permissions each job needs (`packages: write` for push, `contents: write` for the tag-bump commit).
- Gate on the scan: `exit-code: '1'` for fixable HIGH and CRITICAL findings, otherwise the scan only reports.
- Make sure every service with tests is in the test filter.
- Retry the bump push with `git pull --rebase`, because two merges can race.

**GitOps (Argo CD + Kustomize):**

```
infra/k8s/
├── base/                # all Deployments, Services, Ingress (image names without tags)
└── overlays/
    ├── dev/kustomization.yaml    # namespace, images (newName + newTag), patches
    └── prod/kustomization.yaml
```

- The overlay's `images:` block maps the placeholder name in `base` to the GHCR image and SHA tag.
- An Argo CD `Application` points at `infra/k8s/overlays/dev`. With automated sync, prune, and self-heal, the cluster always matches Git. Prod can stay on manual sync.
- **Rollback = `git revert`** of the tag-bump commit.
- A `kustomization.yaml` is a Kustomize recipe, not a Kubernetes object. Point Skaffold at it with `manifests.kustomize.paths` instead of listing it as raw YAML, or you get `no matches for kind "Kustomization"`.
- Private GHCR packages need an `imagePullSecret` in each namespace.

## 16. Production hardening checklist

- [ ] Readiness and liveness probes on every Deployment (add a `/healthz` route)
- [ ] CPU and memory requests and limits
- [ ] `securityContext`: `runAsNonRoot`, `allowPrivilegeEscalation: false`, drop all capabilities
- [ ] Persistent volumes for MongoDB, and durable storage for NATS
- [ ] Backups with a tested restore
- [ ] Secrets from a secret manager or sealed secrets, never committed
- [ ] NetworkPolicies: default deny, then allow only needed paths
- [ ] TLS on the ingress
- [ ] Horizontal pod autoscaling and pod disruption budgets
- [ ] Metrics, logs, dashboards, and alerts
- [ ] Image and manifest scanning in CI, pinned base images
- [ ] Rate limiting and security headers at the ingress

## 17. Troubleshooting log

| Symptom | Cause | Fix |
|---|---|---|
| Ingress rejected: invalid `extension/v1` | Old API version | Use `networking.k8s.io/v1` with the nested `service.name` and `service.port.number` backend |
| Ingress: regex path not allowed with `Prefix` | Regex needs another path type | `pathType: ImplementationSpecific` and `use-regex` annotation |
| Site hangs or `ECONNREFUSED 127.0.0.1` | No tunnel, or `/etc/hosts` points to the wrong IP | Run `minikube tunnel`, use the `EXTERNAL-IP` from `kubectl get svc -n ingress-nginx` |
| Same problem after `minikube delete` | Ingress addon and IP are new | Enable the ingress addon, restart the tunnel, update `/etc/hosts` |
| Mongo or NATS `ECONNREFUSED` at startup | Startup race | Retry loop on connect, restart the deployment |
| Pod never restarts after `process.exit(1)` | `tsx watch` keeps the process alive | Fine in dev. In production run without a watcher |
| `does not provide an export named X` | Type imported as a value under `verbatimModuleSyntax` | `import type { X }` |
| Jest: `exports is not defined` | ESM and CommonJS mismatch | Configure the ESM preset in Jest |
| Jest: `jest is not defined` | `jest` global missing in ESM | `import { jest } from "@jest/globals"` |
| `next is not a function` when saving | `mongoose-update-if-current` on Mongoose 9 | Use `optimisticConcurrency` and `versionKey` |
| "increments version on multiple saves" fails | Document unchanged between saves | Modify a field between saves |
| Stripe: `Neither apiKey nor config.authenticator` | Key read at import time | Set a dummy `STRIPE_KEY` before importing, mock with `jest.spyOn` |
| `MongoMemoryServer` crash (`fassert`, code 100) | Parallel workers or a bad cached binary | `--runInBand`, clear the binary cache, `MONGOMS_DEBUG=1` |
| Test: `Cannot access NATS client before connecting` | Real NATS wrapper used in a test | Mock `nats-wrapper` with `__mocks__` |
| `npm publish` E403 over previous version | Ran `npm pub`, not `npm run pub` | Use the script that bumps the version first |
| `ERR_MODULE_NOT_FOUND` for `common` | Stale build or missing files in the package | Rebuild and republish, pin the exact version |
| Old shared code still in the image | Docker cached the `npm install` layer | Change the pinned version in `package.json` |
| `ImagePullBackOff` | Image name or tag mismatch, private registry | Match Skaffold's artifact name, add an `imagePullSecret` |
| 502 from ingress | Pod not ready, wrong Service port or selector | Check labels, `targetPort`, pod logs |
| `typescript@7` vs `ts-node` conflict | Incompatible versions | Pin `typescript@~5.4.0`, drop unsupported tsconfig options |
| `no matches for kind "Kustomization"` in Skaffold | `kustomization.yaml` deployed as raw YAML | Use `manifests.kustomize.paths` |
| `admission webhook denied: host and path already defined` | Two Ingresses share a host | Delete the stale one or give each environment a distinct host |
| `EMFILE: too many open files` / `failed to create fsnotify watcher` | Host inotify limits exhausted by watchers | Raise `fs.inotify.max_user_instances` and `max_user_watches`, remove unused clusters |
| `401` on Next.js page load | Cookie not forwarded during server-side rendering | Forward `req.headers` in `build-client` |

## 18. Interview talking points

- **Why events instead of REST between services?** Temporal decoupling: a slow or down service does not block others, and new consumers can subscribe without changing publishers. The cost is eventual consistency and harder debugging.
- **How do you handle out-of-order or duplicate events?** Version every document, process an update only when `version - 1` matches, and do not ack otherwise so the event is redelivered. Make handlers idempotent.
- **What happens if `payments` is down?** Events wait in NATS. The durable subscription resumes from the last ack when it returns.
- **Why a database per service?** Independent deployment and schema changes, no hidden coupling, and failure isolation. The cost is replicated data and no cross-service joins.
- **How do you prevent double-selling a ticket?** The ticket carries `orderId` as a lock, orders check it, and version checking rejects stale updates.
- **What are the downsides of a shared library?** Every change needs a publish and an upgrade in each consumer, and services can drift onto different versions.
- **How does an order expire?** `order:created` schedules a delayed job; when it fires, `expiration:complete` lets `orders` cancel the order if it is not paid, which releases the ticket.
- **How does a change reach production?** Merge, CI tests and scans, the image is pushed with the commit SHA, CI updates the tag in Git, and Argo CD syncs the cluster. Rollback is a Git revert.

## 19. Glossary

| Term | Meaning |
|---|---|
| At-least-once delivery | A message may arrive more than once, never zero times (if acknowledged correctly). |
| Idempotent | Running the same operation twice has the same effect as once. |
| Eventual consistency | Replicas converge to the same state after a short delay. |
| Optimistic concurrency | Update only if the stored version still matches, instead of locking. |
| Queue group | Replicas of one service share work: one gets each event. |
| Durable subscription | The server remembers acknowledged events across restarts. |
| Ingress | Kubernetes rules that route outside HTTP traffic to Services. |
| Kustomize overlay | Environment-specific patches applied on top of a shared base. |
| GitOps | Git is the source of truth for desired cluster state; a controller reconciles to it. |
| ADR | Architecture decision record: a short file explaining one design choice. |
