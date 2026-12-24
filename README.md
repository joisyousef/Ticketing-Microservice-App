# Ticketing: Event-Driven Microservices Marketplace

A ticket marketplace built as a set of independent microservices. Users sign up, list tickets for sale, reserve them by creating orders, and pay with Stripe. Unpaid orders expire automatically and release their tickets.

This repository is also a hands-on study of backend engineering and DevOps: event-driven services, production-style container images, Kubernetes, GitHub Actions, Terraform, Kustomize, and Argo CD. The infrastructure is intended to run locally on **Minikube**.

> **Project status:** The application, container images, CI workflow, Minikube workloads, Kustomize environments, Metrics Server, and HPAs have been implemented and tested. The observability stack has **not** been installed. Persistent volumes were intentionally skipped to avoid consuming additional local disk space. Argo CD and Sealed Secrets were installed through Terraform, but a later `terraform destroy` uninstalled their Helm releases; see [Current cluster state](#current-cluster-state) before using GitOps commands.

## Contents

- [Application architecture](#application-architecture)
- [Services](#services)
- [Event contracts](#event-contracts)
- [Engineering decisions](#engineering-decisions)
- [Container images](#container-images)
- [CI pipeline](#ci-pipeline)
- [Kubernetes and GitOps](#kubernetes-and-gitops)
- [Terraform and Minikube](#terraform-and-minikube)
- [Secrets management](#secrets-management)
- [Autoscaling and resource configuration](#autoscaling-and-resource-configuration)
- [Storage decision](#storage-decision)
- [Current cluster state](#current-cluster-state)
- [Repository layout](#repository-layout)
- [Local development](#local-development)
- [Testing](#testing)
- [Implemented work and remaining scope](#implemented-work-and-remaining-scope)

## Tech stack

| Area | Technologies |
|---|---|
| Backend | Node.js, TypeScript, Express, Mongoose |
| Frontend | React, Next.js (server-side rendering) |
| Data | MongoDB (database per service), Redis |
| Messaging | NATS Streaming Server |
| Payments | Stripe API |
| Shared code | Private npm package: `@elsrogy-tickets/common` |
| Containers | Docker, multi-stage production Dockerfiles, non-root runtime users |
| Kubernetes | Minikube, Kubernetes Deployments, Services, Ingress, HPA |
| Ingress | ingress-nginx |
| Local development | Skaffold |
| Infrastructure | Terraform, Kubernetes provider, Helm provider, local Terraform state |
| CI | GitHub Actions, `dorny/paths-filter`, Docker Buildx, Trivy |
| Image registry | GitHub Container Registry (GHCR) |
| GitOps | Kustomize, Argo CD |
| Metrics API | Kubernetes Metrics Server |
| Secret encryption work | Sealed Secrets, `kubeseal` (migration prepared but not completed) |
| Testing | Jest, Supertest, mongodb-memory-server |

## Application architecture

```mermaid
flowchart LR
    Browser --> Ingress[ingress-nginx]
    Ingress --> Client[client / Next.js]
    Ingress --> Auth[auth]
    Ingress --> Tickets[tickets]
    Ingress --> Orders[orders]
    Ingress --> Payments[payments]

    Auth --- AuthDB[(Auth MongoDB)]
    Tickets --- TicketsDB[(Tickets MongoDB)]
    Orders --- OrdersDB[(Orders MongoDB)]
    Payments --- PaymentsDB[(Payments MongoDB)]
    Expiration[expiration worker] --- Redis[(Redis / Bull queue)]

    Tickets <--> NATS{{NATS Streaming}}
    Orders <--> NATS
    Payments <--> NATS
    Expiration <--> NATS
```

### Services

| Service | Responsibility |
|---|---|
| `auth` | Sign up, sign in, sign out, current user. Issues a JWT stored in a cookie session. |
| `tickets` | Create, read, and update tickets. Locks a ticket while an order reserves it. |
| `orders` | Create and cancel orders, reserve tickets, and maintain a local replica of ticket data. |
| `payments` | Charges orders through Stripe and records payments. |
| `expiration` | Schedules delayed expiration jobs using a Redis-backed queue and publishes expiration events. |
| `client` | Next.js web app for authentication, ticket listing, orders, and payments. |
| `common` | Shared npm package containing custom errors, middleware, event types, and base publisher/listener classes. |

### Event contracts

Services communicate asynchronously through NATS Streaming rather than making direct service-to-service calls for these workflows.

| Event | Published by | Reacted to by |
|---|---|---|
| `ticket:created` / `ticket:updated` | tickets | orders |
| `order:created` | orders | tickets, payments, expiration |
| `order:cancelled` | orders | tickets, payments |
| `expiration:complete` | expiration | orders |
| `payment:created` | payments | orders |

## Engineering decisions

- **Database per service:** Each service owns its data. Other services maintain replicas of the data they need through events.
- **Typed events:** Generic `Publisher<T>` and `Listener<T>` base classes in `common` provide compile-time checking of event subjects and payloads.
- **Reliable event handling:** Listeners use manual acknowledgements, durable subscriptions, and queue groups to support redelivery and shared work across replicas.
- **Optimistic concurrency:** Versioned documents and version-checked event handling help prevent stale or out-of-order updates from overwriting newer state.
- **Consistent errors:** A shared `CustomError` hierarchy and error middleware standardize API error responses.
- **Shared library:** Common code is published as a versioned private npm package instead of being copied between services.
- **Cookie-based JWT authentication:** Services can identify the user from the signed JWT without calling the auth service for each request.
- **Isolated tests:** Service tests use an in-memory MongoDB where configured, with external dependencies such as NATS and Stripe replaced by test doubles where appropriate.

## Container images

Production Dockerfiles were added for all six deployable services:

- `auth`
- `tickets`
- `orders`
- `payments`
- `expiration`
- `client`

The backend images use multi-stage builds, install production dependencies separately, and run as a non-root user. The Next.js client has a separate production build and runtime flow.

The backend runtime currently uses `tsx` to execute TypeScript source in the production container. This was an intentional simplification for the learning project; it is not the optimized compiled-JavaScript approach (`tsc` followed by `node dist/...`).

Images are published to private GHCR packages and tagged with the Git commit SHA. The CI workflow builds only services whose directories changed. Trivy scans the built images for `CRITICAL` and `HIGH` vulnerabilities. **The current Trivy configuration is report-only** (`exit-code: '0'`), so findings do not block image publication.

The deployed image names follow this pattern:

```text
ghcr.io/joisyousef/ticketing-<service>:<git-commit-sha>
```

## CI pipeline

Workflow: `.github/workflows/ci.yaml`

The GitHub Actions workflow currently:

1. Detects changed service directories with `dorny/paths-filter`.
2. Selects test jobs using a matrix strategy for the services currently listed by the test filter.
3. Builds production images with Docker Buildx for changed services on pushes to `master`.
4. Authenticates to GHCR using the repository-provided `GITHUB_TOKEN`.
5. Runs Trivy against the built image.
6. Pushes the SHA-tagged image to GHCR.
7. Runs the `update-dev` job after successful image builds. The job calls `.github/scripts/bump_dev_images.py` to update only the changed service image tags in the Dev Kustomize overlay and commits that manifest change.

The image-tag update script was tested locally with a temporary Kustomize file. The complete code-push → image-publish → manifest-bump → Argo CD deployment flow has **not yet been confirmed end-to-end**.

**Known CI gap:** The current `test-filter` includes `auth`, `tickets`, `client`, and `payments`. Orders and Expiration test coverage in the workflow was intentionally left for later review. The full CI test matrix should not be considered complete yet.

## Kubernetes and GitOps

### Minikube

Minikube is the selected and only active Kubernetes environment. The current kubeconfig context was verified as `minikube`; `kind get clusters` returned no Kind clusters. The Terraform configuration was migrated away from the Kind provider and configured to connect to the existing Minikube context.

The cluster has been used to run:

- ingress-nginx
- the Ticketing application in separate `ticketing-dev` and `ticketing-prod` namespaces
- Metrics Server
- Argo CD (installed previously through Helm/Terraform; currently uninstalled after `terraform destroy`)
- Sealed Secrets (installed previously through Helm/Terraform; currently uninstalled after `terraform destroy`)

### Kustomize layout

Kubernetes manifests are organized into a shared base and two environment overlays:

```text
infra/k8s/
├── base/
│   ├── auth-depl.yaml
│   ├── auth-mongo-depl.yaml
│   ├── client-depl.yaml
│   ├── expiration-depl.yaml
│   ├── expiration-redis-depl.yaml
│   ├── ingress-srv.yaml
│   ├── nats-depl.yaml
│   ├── orders-depl.yaml
│   ├── orders-mongo-depl.yaml
│   ├── payments-depl.yaml
│   ├── payments-mongo-depl.yaml
│   ├── tickets-depl.yaml
│   ├── tickets-mongo-depl.yaml
│   ├── hpa.yaml
│   └── kustomization.yaml
└── overlays/
    ├── dev/
    │   ├── kustomization.yaml
    │   └── secrets/        # SealedSecret manifests prepared; migration not completed
    └── prod/
        ├── kustomization.yaml
        └── secrets/        # SealedSecret manifests prepared; migration not completed
```

The base contains the shared application resources. The overlays set the namespace, replace the original image names with pinned GHCR images, configure image pull secrets, and set the environment-specific Ingress hostname.

| Environment | Namespace | Ingress hostname | Sync policy |
|---|---|---|---|
| Dev | `ticketing-dev` | `dev.ticketing.dev` | Automated sync, prune, and self-heal |
| Prod | `ticketing-prod` | `prod.ticketing.dev` | Manual sync / promotion |

The Dev and Prod overlays were both rendered and deployed successfully. At the last successful validation before Terraform was destroyed, each environment had 12/12 Deployments ready, five HPAs, and a configured Ingress.

### Ingress

The ingress-nginx controller is installed in the `ingress-nginx` namespace. The application Ingress uses these local hostnames:

- `http://dev.ticketing.dev`
- `http://prod.ticketing.dev`

The observed Minikube Ingress address was `192.168.49.2`; use `minikube ip` to get the current address before updating `/etc/hosts`. Local TLS/cert-manager/mkcert was not implemented, so the documented endpoints are HTTP rather than HTTPS.

### Argo CD Applications

Application manifests are stored under `infra/argocd/applications/`:

- `ticketing-dev.yaml`: watches `infra/k8s/overlays/dev` on `master` and enables automated sync, pruning, and self-healing.
- `ticketing-prod.yaml`: watches `infra/k8s/overlays/prod` on `master` and deliberately does not enable automated sync. Production is promoted manually.

Both applications were successfully synchronized and validated before the later Terraform destroy. Their Application custom resources remained in Kubernetes afterwards, but without the Argo CD controller they cannot perform reconciliation.

## Terraform and Minikube

Terraform uses local state and the Kubernetes and Helm providers. The cluster itself is started and managed by the Minikube CLI; Terraform connects to the `minikube` kubeconfig context.

The Terraform configuration was changed from a Kind-cluster resource to Helm releases for:

- Argo CD chart `argo-cd` version `10.20.4`.
- Sealed Secrets chart `sealed-secrets` version `2.22.0`.

Both Helm releases were installed through Terraform. A later `terraform destroy` removed the Helm releases and emptied Terraform state. The Minikube cluster and the already-running Ticketing workloads were not destroyed.

To restore the Terraform-managed platform components, first inspect the Sealed Secrets key situation (see [Secrets management](#secrets-management)), then run `terraform apply` from `infra/terraform/` to recreate the configured Helm releases.

## Secrets management

The application requires these Kubernetes Secrets in **each** environment namespace:

- `jwt-secret` (`JWT_KEY`)
- `stripe-secret` (`STRIPE_KEY`)
- `ghcr-pull` (private GHCR image-pull credentials)

The secrets were created/copied into both `ticketing-dev` and `ticketing-prod`. Their names and required keys are referenced from the Deployments; the actual values are not stored in this README.

Sealed Secrets migration progress:

- Sealed Secrets controller chart `2.22.0` / controller `0.41.2` was installed.
- `kubeseal` CLI `0.41.2` was installed locally.
- The existing Kubernetes Secrets were annotated for management by Sealed Secrets.
- Six strict-scope SealedSecret YAML files were generated: three for Dev and three for Prod.
- Both Kustomize overlays rendered three `SealedSecret` resources successfully.

**The migration was not completed:** `kubeseal --validate`, controller reconciliation, commit/push, and replacement of the live Secrets by controller-managed Secrets were not confirmed. The controller was subsequently uninstalled by `terraform destroy`. The private-key backup was requested but its successful creation was not confirmed. Before reinstalling the controller, check whether the original key backup exists. If it does not, the existing plaintext Kubernetes Secrets are still available to reseal using the new controller's certificate after reinstalling it; do not assume the old ciphertext will work with a newly generated key.

Never commit plaintext Secrets, Docker credentials, or the Sealed Secrets private key to Git.

## Autoscaling and resource configuration

Metrics Server was enabled using the Minikube addon. `kubectl top nodes` and `kubectl top pods -A` returned CPU and memory metrics successfully.

Resource requests and limits were added to the six application Deployments:

| Resource | Request | Limit |
|---|---:|---:|
| CPU | `100m` | `500m` |
| Memory | `128Mi` | `512Mi` |

Five `autoscaling/v2` HPAs were added to the shared base:

| HPA | Target Deployment | Minimum | Maximum | CPU target |
|---|---|---:|---:|---:|
| `auth-hpa` | `auth-depl` | 1 | 3 | 70% |
| `tickets-hpa` | `tickets-depl` | 1 | 3 | 70% |
| `orders-hpa` | `orders-depl` | 1 | 3 | 70% |
| `payments-hpa` | `payments-depl` | 1 | 3 | 70% |
| `client-hpa` | `client-depl` | 1 | 3 | 70% |

Expiration was intentionally excluded because scaling background workers requires considering message-consumption concurrency and duplicate job processing. HPA metrics were eventually available in both Dev and Prod; all five HPAs showed CPU readings before the Terraform destroy.

## Storage decision

Persistent volumes and PVCs were **intentionally skipped** to avoid consuming additional local storage. MongoDB, Redis, and NATS therefore use ephemeral container storage in the current setup.

This is a known limitation: data may be lost when Pods or containers are replaced. The project does not currently implement persistent database volumes, scheduled backups, MinIO backups, or restore testing.

## Current cluster state

The most recent infrastructure action was `terraform destroy` (December 2026). The observed result was:

- Minikube remained running and was still the only kubeconfig context.
- Existing Ticketing Deployments and Pods remained in the `default`, `ticketing-dev`, and `ticketing-prod` namespaces.
- `helm list -A` returned no Helm releases.
- `terraform state list` returned no resources.
- Argo CD Application objects (`ticketing-dev` and `ticketing-prod`) remained, but the `argocd` namespace had no controller Pods.
- The Sealed Secrets controller was also removed.

Consequently, the last reported `Synced` / `Healthy` Application statuses are stale status fields, not evidence that Argo CD is currently reconciling the cluster. Terraform configuration still defines the Helm releases, but they must be recreated with `terraform apply` before GitOps reconciliation resumes.

There is also an older Ticketing deployment in the `default` namespace alongside the GitOps-managed namespaces. It has not yet been cleaned up. Avoid deleting it until the Dev and Prod deployments and ingress have been checked.

## Repository layout

```text
.
├── auth/                         # Auth microservice
├── tickets/                      # Tickets microservice
├── orders/                       # Orders microservice
├── payments/                     # Payments microservice
├── expiration/                   # Expiration worker
├── client/                       # Next.js frontend
├── common/                       # Shared npm package source
├── infra/
│   ├── argocd/applications/      # Dev and Prod Argo CD Applications
│   ├── k8s/
│   │   ├── base/                 # Shared Kubernetes resources
│   │   └── overlays/             # Dev and Prod Kustomize overlays
│   └── terraform/                # Minikube-connected Helm/Kubernetes providers
├── .github/
│   ├── scripts/                  # Dev image-tag update script
│   └── workflows/                # GitHub Actions CI workflow
├── skaffold.yaml                # Local development workflow
└── README.md
```

## Local development

### Prerequisites

Docker, Minikube, `kubectl`, Helm, Terraform, Skaffold, Node.js/npm, and `kubeseal` if working on the Sealed Secrets migration.

### Start Minikube

```bash
minikube start
minikube addons enable ingress
minikube addons enable metrics-server
kubectl config use-context minikube
```

### Configure local hostnames

Get the current Minikube IP:

```bash
minikube ip
```

Add the returned IP to `/etc/hosts` for the hosts you intend to test:

```text
<MINIKUBE_IP> dev.ticketing.dev prod.ticketing.dev
```

The Ingress configuration currently uses HTTP; TLS was not configured.

### Restore Terraform-managed controllers

The current Terraform state was emptied by `terraform destroy`. From the repository root:

```bash
cd infra/terraform
terraform init
terraform plan
terraform apply
```

Review the plan before applying. This recreates the configured Argo CD and Sealed Secrets Helm releases. If SealedSecret manifests are present, confirm that their ciphertext matches the restored controller's key before relying on them.

### Access Argo CD

After restoring Argo CD:

```bash
kubectl port-forward svc/argocd-server -n argocd 8080:443
```

Open `https://localhost:8080`. Retrieve the initial admin password with:

```bash
kubectl -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath='{.data.password}' | base64 -d
```

### Skaffold local development

The repository contains a Skaffold configuration that builds the local development Dockerfiles and uses `infra/k8s/base` as its manifest path. It is intended for the local inner development loop. Avoid running Skaffold against the same resources while Argo CD is managing the Dev/Prod overlays, because both tools could attempt to manage overlapping Kubernetes objects.

```bash
skaffold dev
```

## Testing

Each service has its own test suite. For example:

```bash
cd auth
npm ci
npm test
```

The CI workflow uses `npm ci` and `npm run test:ci --if-present` for the services included in its test path filter. The test matrix currently does not include Orders or Expiration; this is a known gap intentionally left for later work.

## Implemented work and remaining scope

### Implemented and verified

- Event-driven microservice marketplace application and shared event package.
- Production Dockerfiles for six deployable services, including multi-stage builds and non-root runtime users.
- Six SHA-tagged images published to private GHCR packages.
- GitHub Actions change detection, selected-service test matrix, image build, Trivy scan, and GHCR publication.
- Python script for updating changed Dev image tags, tested locally against a temporary Kustomize file.
- Kustomize base plus Dev and Prod overlays.
- Minikube with ingress-nginx and Metrics Server.
- Dev and Prod Ticketing deployments: 12 Deployments per environment were ready and their Pods were running at the last successful validation.
- Dev automated Argo CD sync configuration and Prod manual promotion configuration.
- CPU/memory requests and limits plus five HPAs in each environment.
- Terraform configuration migrated from the Kind provider to Minikube-connected Kubernetes and Helm providers.

### Partially implemented

- End-to-end automated Dev image-tag update has not been tested with a real service-code push.
- CI test coverage does not yet include Orders and Expiration.
- Sealed Secrets manifests were generated and rendered, but validation and controller reconciliation were not completed.
- Terraform configuration defines Argo CD and Sealed Secrets, but the releases were removed by the later `terraform destroy`; Terraform state is currently empty.

### Intentionally skipped or not implemented

- PersistentVolumes / PersistentVolumeClaims for MongoDB, Redis, and NATS.
- Prometheus, Grafana, Loki, and Alertmanager. **Observability has not been implemented.**
- Local TLS / cert-manager / mkcert.
- Network-policy rollout and CNI enforcement verification.
- Kyverno, SBOM generation, ZAP scans, and image signing.
- k6 load testing, failure drills, and automated cluster rebuild script.
- MinIO backups and restore testing.
- AI track (Qdrant, local embeddings, Ollama, and tracing).
- README/ADR portfolio demo recording beyond this project documentation.

## What this project demonstrates

- Designing service boundaries and coordinating independent services through events.
- Maintaining data consistency in an event-driven system.
- Building and publishing versioned, non-root container images.
- Creating path-filtered CI pipelines and SHA-based image promotion.
- Managing Kubernetes environments with Kustomize and GitOps concepts.
- Using Terraform and Helm to manage Kubernetes platform components.
- Enabling CPU-based autoscaling with Metrics Server and HPAs.
- Understanding operational trade-offs around ephemeral storage, secret encryption, and observability.
