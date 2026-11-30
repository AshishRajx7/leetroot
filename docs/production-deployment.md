# LeetRoot Production Deployment Guide

This document provides complete, step-by-step instructions for deploying the **LeetRoot: Real-World DSA Pattern Finder** engine and API to a production environment.

---

## 1. Production Architecture

LeetRoot uses a decoupled, event-driven micro-service topology optimized for high-throughput background processing and sub-50ms API response latency for the browser extension.

### Topology Diagram

```
                             +-----------------------------+
                             |  Chrome Browser Extension   |
                             |  (leetcode.com user visit)  |
                             +--------------+--------------+
                                            |
                                            | HTTPS / CORS
                                            v
                             +-----------------------------+
                             |     Reverse Proxy / ALB     |
                             |    (TLS Termination / WAF)  |
                             +--------------+--------------+
                                            |
                                            | Port 4000
                                            v
                      +-------------------------------------------+
                      |       LeetRoot API Server (MODE=api)      |
                      |   - /api/v1/problems/:slug/examples       |
                      |   - /health/live, /health/ready           |
                      |   - /api/metrics (Protected)              |
                      +-------+---------------------------+-------+
                              |                           |
                Cache Read /  |                           |  Query Verified
                Job Enqueue   |                           |  Examples
                              v                           v
              +---------------+---------------+   +-------+--------------------+
              |        Redis 7 Cluster        |   |    PostgreSQL 16 Engine    |
              |   - BullMQ Queue Storage      |   |   - Source of Truth        |
              |   - Cache-Aside (TTL: 24h)    |   |   - Covering Indexes       |
              |   - Policy: noeviction        |   |   - Transactional Schema   |
              +---------------+---------------+   +-------+--------------------+
                              ^                           ^
                              |                           |
                 Job Dequeue  |                           |  Persist Verified
                 (scan/verify)|                           |  Candidates
                              +-------------+-------------+
                                            |
                      +---------------------+---------------------+
                      |     LeetRoot Worker (MODE=worker)         |
                      |   1. Repo Discovery (GitHub Tree)         |
                      |   2. Tree-sitter AST Candidate Detection  |
                      |   3. NVIDIA NIM Verification (40 RPM)     |
                      |   4. LeetCode Catalog Sync Engine         |
                      +-------+---------------------------+-------+
                              |                           |
                    Git Tree  |                           |  NIM Semantic
                    Fetches   |                           |  Verification
                              v                           v
              +---------------+---------------+   +-------+--------------------+
              |      GitHub REST/Raw API      |   |    NVIDIA NIM API Gate     |
              |   (5,000 req/hr with PAT)     |   | (Fail-closed verification) |
              +-------------------------------+   +----------------------------+
```

### Component Roles & Scaling Characteristics

| Component | Process Mode | Scaling Model | Resource Profile | Critical Constraints |
| :--- | :--- | :--- | :--- | :--- |
| **API Server** | `MODE=api` | Horizontal ($N$ replicas behind ALB) | CPU: Low, Mem: 256–512MB | Sub-50ms latency target; stateless; reads cache/DB only |
| **Worker Engine** | `MODE=worker` | Vertical / Controlled (1–2 replicas) | CPU: High (AST parsing), Mem: 1GB | Shared NIM rate limit ceiling: 40 RPM max; concurrency=1 on NIM |
| **PostgreSQL 16** | Database | Primary + Read Replicas (optional) | Storage: Persistent SSD, Mem: 1–2GB | Connection pool budget = $(N_{api} \times 10) + (N_{worker} \times 10)$ |
| **Redis 7** | Cache & Queue | Primary with AOF/RDB persistence | Mem: 512MB–1GB | Policy **must** be `noeviction` to prevent BullMQ job loss |

---

## 2. Infrastructure Prerequisites

Before deploying LeetRoot, ensure the following infrastructure is provisioned:

1. **Linux Host / Cluster**: Ubuntu 22.04 LTS or Kubernetes cluster (1.26+) with Docker 24+ and Docker Compose v2.
2. **PostgreSQL Database**: PostgreSQL 16 or newer (Self-hosted or AWS RDS / GCP Cloud SQL).
3. **Redis Store**: Redis 7.0 or newer with persistent storage enabled.
4. **Outbound Internet Access**:
   - `https://api.github.com` and `https://raw.githubusercontent.com`
   - `https://integrate.api.nvidia.com` (NVIDIA NIM Gateway)
   - `https://leetcode.com` (GraphQL Catalog Ingestion)
5. **TLS Certificate**: A valid SSL certificate for your public API domain.

---

## 3. Environment Variable Configuration

Create `/etc/leetroot/production.env` (or a Kubernetes Secret) with permissions `600`:

```bash
# Core Mode
NODE_ENV=production
MODE=api                  # Set to 'api' for web server, 'worker' for background jobs, 'all' for single container
PORT=4000
LOG_LEVEL=info

# PostgreSQL
DATABASE_URL=postgresql://leetroot_user:STRONG_PASSWORD_HERE@postgres.internal.net:5432/leetroot_prod
POSTGRES_POOL_MAX=10
POSTGRES_SSL=false        # Set to 'true' for RDS / Cloud SQL

# Redis
REDIS_URL=redis://redis.internal.net:6379/0
CACHE_TTL_SECONDS=86400

# Security & Admin Authentication (Minimum 16 characters, 32+ hex recommended)
# Standardized as ADMIN_API_KEY (supports METRICS_AUTH_TOKEN / METRICS_TOKEN as aliases)
ADMIN_API_KEY=b9f2c8d17e3a45690b2e8d7123456789abcdef0123456789
CORS_ORIGIN=*

# Upstream API Tokens
# GITHUB_TOKEN: Required for MODE=worker to prevent 60 req/hr IP rate limits
GITHUB_TOKEN=ghp_YOUR_GITHUB_PERSONAL_ACCESS_TOKEN

# NVIDIA_NIM_API_KEY: Required for verification worker (unless DISABLE_VERIFY_WORKER=true)
NVIDIA_NIM_API_KEY=nvapi-YOUR_NVIDIA_NIM_TOKEN
NVIDIA_NIM_BASE_URL=https://integrate.api.nvidia.com/v1
NVIDIA_NIM_MODEL=meta/llama-3.3-70b-instruct
DISABLE_VERIFY_WORKER=false   # Set to 'true' to deploy scanning/sync workers without NIM credits
AUTO_SEED=false
```

### Mode-Aware Environment Validation Matrix

LeetRoot enforces fail-fast validation at boot based on the active `MODE`:

| Configuration Variable | Required for `MODE=api` | Required for `MODE=worker` | Required for `MODE=all` | Fail-Fast Condition |
| :--- | :---: | :---: | :---: | :--- |
| `DATABASE_URL` | **Yes** | **Yes** | **Yes** | Missing, empty, or default dev password (`leetroot_secret`) |
| `REDIS_URL` | **Yes** | **Yes** | **Yes** | Missing or empty |
| `ADMIN_API_KEY` | **Yes** | No | **Yes** | Missing or length $< 16$ characters |
| `GITHUB_TOKEN` | No | **Yes** | **Yes** | Missing or empty (prevents 60 req/hr rate limits) |
| `NVIDIA_NIM_API_KEY` | No | **Yes\*** | **Yes\*** | Missing, demo, or mock key (\*unless `DISABLE_VERIFY_WORKER=true`) |

> [!WARNING]
> Never set `DATABASE_URL` with the development password `leetroot_secret`. In production, LeetRoot will fail-fast at boot if default secrets or short admin keys (<16 chars) are detected.

---

## 4. Docker Image Build

The application uses a 2-stage build on **Node.js 22 LTS (Active LTS runtime)** (`node:22-alpine`) that compiles TypeScript in the builder stage and packages a minimal Alpine runtime running under the non-root `node` user with `tini` signal handling:

```bash
# Build production Docker image
docker build -t leetroot:1.0.0 -f Dockerfile .

# Verify image size (target < 200MB)
docker images leetroot:1.0.0
```

---

## 5. Database Provisioning & Indexing Architecture

### Production Indexing Architecture
LeetRoot associates LeetCode problems with verified open-source code examples through a high-performance topic taxonomy join:
$$\text{LeetCode Problem} \xrightarrow{\text{slug}} \text{LeetCode Problem Tags} \xrightarrow{\text{tag\_id}} \text{Code Example Tags} \xrightarrow{\text{example\_id}} \text{Code Examples}$$

The database schema utilizes the following purpose-built indexes to ensure $O(\log n)$ performance:
1. `idx_code_example_tags_covering` on `code_example_tags (leetcode_tag_id, code_example_id)`: **Primary covering index** enabling direct index-only lookups from topic tags to verified example IDs without full table scans.
2. `idx_problem_tags_problem` on `leetcode_problem_tags (leetcode_problem_id)`: Fast index lookup of problem-tag relationships.
3. `idx_problems_slug` on `leetcode_problems (title_slug)`: Index for resolving incoming browser extension problem requests.
4. `idx_code_examples_repo` on `code_examples (repo_id)`: Foreign key index for repo joins.
5. `uq_code_examples_location` on `code_examples (repo_id, file_path, start_line, end_line)`: Guarantees idempotency on duplicate verification jobs.

### Connection Pool Budgeting

Calculate max database connections so PostgreSQL never runs out of backend processes:

$$\text{Total Max Connections} = (N_{\text{API Replicas}} \times \text{POSTGRES\_POOL\_MAX}) + (N_{\text{Worker Replicas}} \times \text{POSTGRES\_POOL\_MAX}) + 5 \text{ (admin/migrator)}$$

With 2 API replicas and 1 Worker replica at `POSTGRES_POOL_MAX=10`:
$$\text{Total} = (2 \times 10) + (1 \times 10) + 5 = 35 \text{ connections}$$

Set `max_connections = 100` in `postgresql.conf`.

---

## 6. Migration Execution

LeetRoot features an advisory-locked, idempotent migration engine. Migrations can be executed independently prior to deploying new application versions:

```bash
# Run migrations using the production container
docker run --rm \
  --env-file /etc/leetroot/production.env \
  leetroot:1.0.0 npm run db:migrate
```

### Advisory Lock Safety

`migrator.ts` acquires lock ID `74213904`. If multiple replicas start simultaneously, only the lock holder runs schema changes; subsequent replicas wait, check `schema_migrations`, and safely skip applied versions.

---

## 7. Redis Configuration & Queue Safety

### Memory & Eviction Policy

Configure Redis with:

```text
maxmemory 512mb
maxmemory-policy noeviction
appendonly yes
appendfsync everysec
```

> [!IMPORTANT]
> **Why `noeviction`?**
> Redis serves both BullMQ job queues and the API example cache. If an eviction policy like `allkeys-lru` is used, Redis might silently discard active BullMQ hashes or delayed sets under memory spikes, permanently corrupting in-flight scan jobs. `noeviction` ensures queue structures remain intact.

---

## 8. API Deployment

Deploy API containers behind an Application Load Balancer or Nginx:

```bash
# Start API container
docker run -d \
  --name leetroot-api \
  --restart unless-stopped \
  --env-file /etc/leetroot/production.env \
  -e MODE=api \
  -p 4000:4000 \
  leetroot:1.0.0
```

---

## 9. Worker Deployment

Deploy Worker containers:

```bash
# Start Worker container
docker run -d \
  --name leetroot-worker \
  --restart unless-stopped \
  --env-file /etc/leetroot/production.env \
  -e MODE=worker \
  leetroot:1.0.0
```

---

## 10. Health & Readiness Verification

LeetRoot uses a mode-aware health check mechanism via `dist/scripts/healthcheck.js` that evaluates the appropriate health signals for each runtime:

### 1. API Liveness Probe (`MODE=api` or `MODE=all`)
```bash
curl -i http://localhost:4000/health/live
# HTTP/1.1 200 OK
# {"status":"ok","uptimeSeconds":124,"timestamp":"2026-11-22T..."}
```

### 2. API Readiness Probe (`MODE=api` or `MODE=all`)
```bash
curl -i http://localhost:4000/health/ready
# HTTP/1.1 200 OK
# {"status":"ready","dependencies":{"postgres":"connected","redis":"connected"},"timestamp":"..."}
```

### 3. Worker Process Health (`MODE=worker`)
The worker process writes a periodic heartbeat timestamp to `/tmp/leetroot-worker-heartbeat` every 5 seconds. The container healthcheck verifies this heartbeat without exposing an unnecessary public HTTP port:
```bash
# Execute container healthcheck directly
docker exec leetroot-worker node dist/scripts/healthcheck.js
# Exits with 0 if worker heartbeat is healthy (<30s staleness)
```

### 4. Canonical Examples API
```bash
curl -i http://localhost:4000/api/v1/problems/merge-k-sorted-lists/examples?limit=5
# HTTP/1.1 200 OK
```

### 5. Operational Metrics (Authenticated)
```bash
curl -i -H "x-admin-token: YOUR_ADMIN_API_KEY" http://localhost:4000/api/metrics
# HTTP/1.1 200 OK
```

---

## 11. Log Inspection & Monitoring

Production logs are formatted as single-line JSON objects with timestamps, log levels, service tags, and execution durations:

```bash
# Stream API logs
docker logs -f leetroot-api

# Stream Worker logs
docker logs -f leetroot-worker
```

Sample JSON Log Entry:
```json
{"timestamp":"2026-11-22T14:15:20.123Z","level":"info","service":"api","method":"GET","path":"/api/v1/problems/two-sum/examples","statusCode":200,"durationMs":14}
```

---

## 12. Backup and Restoration

### Automated Database Backup
```bash
# Dump PostgreSQL to compressed custom format
pg_dump -h postgres.internal.net -U leetroot_prod_user -Fc leetroot_prod > leetroot_backup_$(date +%Y%m%d_%H%M%S).dump
```

### Database Restore
```bash
# Restore to target database
pg_restore -h postgres.internal.net -U leetroot_prod_user -d leetroot_prod --clean --if-exists leetroot_backup_20261122.dump
```

---

## 13. Shutdown and Restart Procedures

Both API and Worker processes register graceful shutdown hooks for `SIGINT` and `SIGTERM`:

1. **Stop Accepting Work**: Workers stop polling BullMQ; API stops accepting new HTTP connections.
2. **Drain In-Flight Work**: Up to 8,000ms is allowed for active AST scans or LLM verification calls to complete.
3. **Close Connections**: BullMQ queues, Redis client, and PostgreSQL pool are closed sequentially.
4. **Grace Period**: Configure orchestrator with `stop_grace_period: 15s` (or `terminationGracePeriodSeconds: 15`).

```bash
# Graceful stop
docker stop -t 15 leetroot-api
docker stop -t 15 leetroot-worker
```

---

## 14. Troubleshooting

| Symptom | Probable Cause | Action |
| :--- | :--- | :--- |
| **Container exits on startup** | Missing or invalid environment variable | Check `docker logs leetroot-api`; verify `DATABASE_URL` and `ADMIN_API_KEY` (min 16 chars). |
| **HTTP 503 on `/health/ready`** | PostgreSQL or Redis unreachable | Inspect database connection; verify `DATABASE_URL` network routing and firewall rules. |
| **All candidates rejected** | Missing `NVIDIA_NIM_API_KEY` | Worker runs fail-closed; verify NIM key in worker environment. |
| **GitHub 403 Rate Limit** | Missing or invalid `GITHUB_TOKEN` | Configure valid GitHub Personal Access Token to raise limit to 5,000 req/hr. |
| **BullMQ jobs stalled** | Worker crashed mid-job | BullMQ stalled interval (30s) automatically re-claims stalled jobs upon worker restart. |

---

## 15. Rollback Procedure

If a deployed version experiences critical errors:

1. **Revert Container Image**:
   ```bash
   docker stop -t 15 leetroot-api leetroot-worker
   docker run -d --name leetroot-api-prev ... leetroot:0.9.0
   docker run -d --name leetroot-worker-prev ... leetroot:0.9.0
   ```
2. **Database Rollback Considerations**:
   - Schema additions in `schema.sql` are additive (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`).
   - Prior code versions continue to function with newer additive columns.
   - If a schema downgrade is strictly required, restore from the pre-deployment dump using `pg_restore`.

---

## Deployment Checklist

- [ ] Production `.env` file populated with secure random credentials (no defaults).
- [ ] PostgreSQL 16+ online with `max_connections >= 100`.
- [ ] Redis 7+ online with `maxmemory-policy noeviction` and AOF enabled.
- [ ] Docker image built and verified with non-root user.
- [ ] Database migrations executed: `npm run db:migrate`.
- [ ] API container started and `/health/live` returns HTTP 200.
- [ ] API container `/health/ready` returns HTTP 200 with both dependencies connected.
- [ ] Metrics endpoint tested with `x-admin-token` header.
- [ ] Worker container started with valid `NVIDIA_NIM_API_KEY`.
- [ ] Stop grace period configured to $\ge 15$ seconds on all container managers.
- [ ] Chrome extension tested against production API endpoint `/api/v1/problems/:slug/examples`.
