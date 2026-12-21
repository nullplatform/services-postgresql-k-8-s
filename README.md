# Postgres DB Service (Kubernetes)

Nullplatform **dependency service** that provisions and manages PostgreSQL instances on Kubernetes via the Bitnami Helm chart. Each application link creates a dedicated database user with configurable `read` / `write` / `admin` permissions.

The service lives under [`postgres-db/`](./postgres-db) so the repo stays open for future PostgreSQL-related services.

## What It Does

- Provisions a PostgreSQL instance via the Bitnami Helm chart (persistence, resources, optional PII security context)
- Generates the admin password on first install and stores it in a per-instance Kubernetes secret
- Creates a dedicated PostgreSQL user per link with scoped `read` / `write` / `admin` permissions
- Exposes `HOSTNAME` / `PORT` / `DBNAME` from the service and `USERNAME` / `PASSWORD` (secret) per link
- Supports ad-hoc `run-ddl-query` and `run-dml-query` actions executed by a throw-away client pod
- Declares the query explorer's three custom link actions (`specs/links/database-user/actions/`), run by the image's worker ([`worker/`](./worker)), not by a workflow

## Repository Layout

```
.
├── postgres-db/
│   ├── specs/
│   │   ├── service-spec.json.tpl         # Service schema (attributes user sees)
│   │   ├── links/database-user.json.tpl  # Link schema (permissions, credentials)
│   │   ├── links/database-user/actions/  # The query explorer's link actions (run by worker/, not by a workflow)
│   │   ├── checklist/                    # OpenTofu module: optional catalog of suggested checklist items for run-statement (outputs only)
│   │   └── actions/
│   │       ├── run-ddl-query.json.tpl
│   │       └── run-dml-query.json.tpl
│   ├── publish/                          # publishes the service as a package (release workflow only)
│   ├── workflows/k8s/                    # Workflow YAMLs (create/update/delete/link/link-update/unlink/run-ddl-query/run-dml-query)
│   ├── scripts/k8s/                      # build_context, build_user_context, do_helm, run_query, write_*_outputs, cleanup_pvc, ensure_tools, ...
│   ├── entrypoint/                       # entrypoint/service/link (agent entrypoint trio)
│   ├── values.yaml                       # Static config (namespace, chart repo, chart version)
│   └── values.yaml.tpl                   # Bitnami chart values template (gomplate)
├── tofu-module/                          # deprecated: registers a copy; kept for root modules that source it
├── worker/                               # The image's worker: runs the query explorer's link actions, and the entrypoint above for everything else (worker/README.md)
└── README.md
```

The image's worker runs the query explorer's three link actions itself, on a worker given `SQL_BROWSER_RESOLVER`, and only those there; a worker without it runs `postgres-db/entrypoint/entrypoint` for everything else, exactly as worker-bridge does: see [`worker/README.md`](./worker/README.md).

## Service Configuration Parameters

Exposed in the nullplatform UI when creating/updating the service:

| Parameter | Type | Default | Allowed Values | Editable After Create |
|---|---|---|---|---|
| `usage_type` | enum | — | `transactions`, `cache`, `configurations` | No |
| `pii` | bool | `false` | | Yes |

The database name is derived from `usage_type` as `<usage_type>_db`.

## Link Parameters (`database-user`)

| Parameter | Type | Default | Description |
|---|---|---|---|
| `permisions.read` | bool | `true` | `SELECT` on all tables in the `public` schema |
| `permisions.write` | bool | `false` | `INSERT / UPDATE / DELETE` on all tables in the `public` schema |
| `permisions.admin` | bool | `false` | DDL / schema management (`SUPERUSER`) |

## Service Attributes (post-create, exported as env vars)

| Attribute | Description |
|---|---|
| `hostname` | ClusterIP of the PostgreSQL service |
| `port` | `5432` |
| `dbname` | Database name |

## Link Attributes (per link, exported as env vars)

| Attribute | Env Var Type | Description |
|---|---|---|
| `username` | plain | Auto-generated PostgreSQL username |
| `password` | secret | Auto-generated password (delivered as secret env var) |

## Workflows

| Workflow | Trigger | What It Does |
|---|---|---|
| `create` | Service created | Renders values, installs/upgrades the Helm release, creates the admin secret on first install, waits for readiness, persists service attributes |
| `update` | Service updated | Re-renders values and runs `helm upgrade`, persists refreshed attributes |
| `delete` | Service deleted | `helm uninstall` + cleanup of PVC / bound PV / admin secret |
| `link` | Application linked | Creates a new user with a random password and applies the permissions |
| `link-update` | Link updated | Revokes everything and re-grants according to the new permissions (password unchanged) |
| `unlink` | Application unlinked | `REASSIGN OWNED` to postgres, `DROP OWNED`, `DROP USER` |
| `run-ddl-query` | Custom action | Validates that the query is DDL (`CREATE / ALTER / DROP / TRUNCATE`) and runs it via a throw-away client pod |
| `run-dml-query` | Custom action | Validates that the query is DML (`SELECT / INSERT / UPDATE / DELETE`), wraps SELECTs in `json_agg(row_to_json(...))` to return structured results |

## Requirements

### nullplatform prerequisites

- A nullplatform agent with kubectl/helm access to the target cluster

### Cluster prerequisites

The Kubernetes cluster where this service runs must have:

- A **default `StorageClass`** — the Bitnami chart requests a `PersistentVolumeClaim` without specifying `storageClassName`. Without a default, the postgres pod will stay `Pending` forever.
- A **running CSI driver** backing that StorageClass, with IAM permissions to create volumes in your cloud. Managed Kubernetes offerings don't all ship one by default — notably AWS EKS requires the `aws-ebs-csi-driver` addon.
- An **nullplatform agent** with RBAC to create `ConfigMap`, `Secret`, `Pod`, `PersistentVolumeClaim` resources in the `postgres-db` namespace and to install Helm releases there. The standard agent chart already grants these.

### Runtime dependencies (on the agent pod)

- `kubectl`
- `helm` (≥ 3.17)
- `gomplate` (used to render `values.yaml.tpl`)
- `jq`, `openssl`, `uuidgen`

Anything missing is installed on-demand by `scripts/k8s/ensure_tools`.

## Install in your organization

The service is published once as the package `np-postgres-db` (specification "Postgres DB"), visible to every organization. You do not copy its specs: you install the package and use it read-only.

How installing a package works, how it coexists with a copy you registered, how to upgrade, and when to fork instead are in the [package installation guide](https://docs.nullplatform.com/docs/packages/install); this section has what is specific to this service.

Already registered a copy with [`tofu-module/`](./tofu-module)? It keeps working, and the module stays in the repository, frozen and deprecated, so a root module that sources it keeps initializing; the package installs next to the copy, as the guide explains.

The service needs no infrastructure layer of its own: the worker runs on the agent's cluster with the agent's Kubernetes identity, and what the cluster must have is in [Requirements](#requirements). Installing it is the nullplatform layer alone:

| Layer | What | Module |
|---|---|---|
| nullplatform (nullplatform API key) | The installation of the package and the agent channel | tofu-modules' `service_package_installation` |
| nullplatform (nullplatform API key), optional | Suggested checklist items for the query explorer's destructive statements, which your organization composes into its own checklist and approval action for service actions | [`postgres-db/specs/checklist`](./postgres-db/specs/checklist), with tofu-modules' `approvals/checklist` and `approvals/action` (see [Approval checklist items](#approval-checklist-items)) |

Pick ONE release of this repository (the latest is on its [releases page](https://github.com/nullplatform/services-postgresql-k-8-s/releases)) and install its version.

```hcl
# ── nullplatform layer ───────────────────────────────────────────────
# For a service the installation is the whole nullplatform side, channel included.
module "postgres_db" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/service_package_installation?ref=v9.16.0"

  nrn                  = var.nrn
  package_slug         = "np-postgres-db"
  package_version      = "X.Y.Z" # the same release, without the v
  agent_tags_selectors = { cluster = "runtime" } # must match the agent's TAGS
}
# Keeping channels in a separate bindings layer instead? Use
# nullplatform/package_installation here and service_definition_agent_association
# there, with package_slug = "np-postgres-db".
```

The link `database-user` and the actions `run-ddl-query` and `run-dml-query` come with the package. To upgrade, move `package_version` to the new release. See tofu-modules' [`service_package_installation`](https://github.com/nullplatform/tofu-modules/tree/main/nullplatform/service_package_installation) for its inputs and outputs.

Prerequisites: an agent whose `TAGS` match the channel's `tags_selectors`, with `public.ecr.aws/nullplatform/*` in `worker.allowedRegistries` and `np-postgres-db` in its `worker_orchestrated_packages` (the worker then runs as the agent's service account, the one with the RBAC above), on a cluster that meets the [cluster prerequisites](#cluster-prerequisites).

The query explorer's link actions need one more pin of the same image, to a worker with `SQL_BROWSER_RESOLVER=postgres-db` and an API key that can read link secrets, fed by its own agent channel: source `service`, filtered by `specification.slug` in `describe-database`, `run-query` and `run-statement`. The service's own channel then excludes the three slugs (`specification.slug` `$nin` them). A worker without `SQL_BROWSER_RESOLVER` leaves those actions alone, so the service's worker does nothing with one it gets; a worker with it leaves every other command alone and never runs the entrypoint, so the query explorer's worker does nothing with a service command it gets. See [Two pins of one image](./worker/README.md#two-pins-of-one-image).

## Approval checklist items

[`postgres-db/specs/checklist`](./postgres-db/specs/checklist) is an optional catalog of suggested checklist items for the service's write actions. It exports them as its output `checklist_items`, in the format of a checklist specification's `definition.items`, and creates nothing: no checklist specification and no approval action. Which actions to gate, with which items and severities, is the organization's policy: it picks the items it wants from this catalog, from other services' and of its own, and composes them into its own checklist. The service runs the same without it; what the service needs to run is in [Requirements](#requirements).

An NRN holds one approval action per action and dimensions, evaluated by one checklist, and every service action is a `service:action:create`: so the organization keeps one checklist and one approval action for the actions of all its services, and a service that created either would collide with it.

Every item applies only to `run-statement` with `kind` `destructive`. The worker refuses a statement whose kind does not match it, so the kind is a field an approval can rely on. A statement of kind `write` matches no item, nor do `run-query` and `describe-database`.

| Item | What it asks |
|---|---|
| `sql_where_clause` | An `UPDATE` or `DELETE` has a `WHERE` (condition gate, a hint read from the statement's text: it applies when `UPDATE` or `DELETE` appears anywhere in the statement, and passes on the word `WHERE`, also inside a comment or a string) |
| `sql_change_ticket` | The change ticket and the reason for the change (manual gate with inputs) |
| `sql_recovery_plan` | Where the backup is, how to undo the change, or why losing the data is acceptable (manual gate, comment required) |

Every id starts with `sql_`, so the items never clash with another service's items. Inputs: `include_change_ticket = false` leaves `sql_change_ticket` out, and `change_ticket_pattern` is the regular expression the ticket's id must match (default a tracker key such as `OPS-1234`; `null` accepts any text); to take only some of the items, filter `checklist_items` by `id`. Use the same release as the rest of the installation.

```hcl
module "postgres_approval_items" {
  source = "git::https://github.com/nullplatform/services-postgresql-k-8-s.git//postgres-db/specs/checklist?ref=vX.Y.Z"
}

module "service_actions_checklist" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/approvals/checklist?ref=v9.30.0"

  nrn  = var.nrn # the applications' NRN or one above it
  name = "service-actions"
  definition = {
    execution_trigger = "any_approval"
    # module.s3_approval_items: the same kind of module, from services-s-3
    items = concat(module.s3_approval_items.checklist_items, module.postgres_approval_items.checklist_items)
  }
}

module "service_actions_approval" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/approvals/action?ref=v9.30.0"

  nrn    = var.nrn
  action = "service:action:create"
  checklist = {
    specification_id = module.service_actions_checklist.current_version_id
    on_fail          = "pending" # a failed checklist waits until the requester cancels or asks for a review
  }
}
```

services-s-3's [`examples/org-stack`](https://github.com/nullplatform/services-s-3/tree/main/aws-s3-bucket/specs/checklist/examples/org-stack) has the whole stack, with an item of the organization's own, and how to adopt an approval action for `service:action:create` created by hand: the API refuses a second one at the same NRN and dimensions.

## How the package is published

Every release publishes a new revision of the package from this repository, in the same run that pushes the worker image ([`.github/workflows/release.yml`](./.github/workflows/release.yml)): the `publish-package` job applies [`postgres-db/publish`](./postgres-db/publish), a stack on tofu-modules' `service_package_publish`, which pins this tag's specs and the image by digest. The package version is the release tag, as for the image. The stack keeps its state where the organization secrets `PACKAGE_STATE_AWS_ACCOUNT_ID`, `PACKAGE_TFSTATE_BUCKET` and `PACKAGE_TFSTATE_REGION` point; the state role is `github-actions-<repository>-package-state` in that account, by convention.

## Important considerations

### Data loss on delete

Deleting the service runs `helm uninstall` and then deletes the PVC (and bound PV, if present). **Any data written to the database is lost.** There is no backup hook in this service — take one out-of-band before deleting if it matters.

### Admin credentials are long-lived

The admin password is generated once, on first install, and persisted in the `<project>-postgres-credentials` Kubernetes secret. Subsequent `helm upgrade` runs reuse it. There is no rotation hook; rotate by deleting the secret and re-running `update`, accepting that any open connections will break.

### Service ClusterIP is an implementation detail

Apps consume the service via the `hostname` attribute, which is the ClusterIP at creation time. ClusterIPs are stable for the lifetime of the Service resource in Kubernetes, so this works — but if the Service is recreated (e.g. `helm uninstall` followed by `helm install`), the IP changes and linked apps need to be re-linked or the service updated.

### Release name is tied to the application

The Helm release name is `<service-slug>-<application-id>-postgres`. That means the same service spec can be instantiated across multiple applications and each gets its own release, but renaming an application after creation is not supported (the release name would drift from the service identifier).

## Troubleshooting

| Symptom | Likely cause | Resolution |
|---|---|---|
| `Failed to get PostgreSQL service IP` | Pod not scheduling | Check node resources and PVC availability; verify the default StorageClass + CSI driver are healthy |
| `Permission denied` on a query | Wrong user permissions | Update the `database-user` link permissions |
| `Only DDL queries are allowed` | Wrong action used | Use `run-dml-query` for `SELECT / INSERT / UPDATE / DELETE` |
| `helm release pending` | Previous install failed mid-flight | `helm rollback` or `helm uninstall` the release and retry |

```bash
# Check pod status
kubectl get pods -n postgres-db

# View logs
kubectl logs -n postgres-db -l app.kubernetes.io/name=postgresql

# Check Helm release
helm status <project>-postgres -n postgres-db
```
