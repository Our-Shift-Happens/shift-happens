# Shift Happens resiliency model

| Item | Value |
|---|---|
| Deliverable | 8. Resiliency model |
| Version | 1.1 |
| Date | 2026-11-30 |
| Authors | Shift Happens team, Faculty of Applied Mathematics and Informatics, Ivan Franko National University of Lviv |
| Related documents | [Architecture](02-architecture.md), sections 5, 6 and 11 · [Concurrency patterns](04-concurrency.md) · [Error handling design](03-error-handling.md) |

**Revision history**

| Version | Date | Author | Change |
|---|---|---|---|
| 1.0 | 2026-11-14 | Shift Happens team | First release for deliverable 8. |
| 1.1 | 2026-11-30 | Shift Happens team | Review fixes: nested timeouts and one table for the retry values, lock timeouts and deadlocks map to 503, slow-call rule for the gateway breakers, errors of internal calls and consumers (section 5.6), two DLQ replay paths, trade abort procedure for `EXECUTING`, cross-Region backup replication and no region RTO in v1, monitoring IDs in the RMA detection column, consumer offset reset after a restore, corrected diagram paths and failure tests. |

## Contents

1. [Summary](#1-summary)
1. [Interaction model](#2-interaction-model)
1. [Component interaction diagram](#3-component-interaction-diagram)
1. [Failure model: RMA workbook](#4-failure-model-rma-workbook)
1. [Resiliency settings](#5-resiliency-settings)
1. [Recovery objectives](#6-recovery-objectives)
1. [Recovery procedures](#7-recovery-procedures)
1. [Failure tests](#8-failure-tests)
1. [Related documents](#9-related-documents)

## 1. Summary

The resiliency model answers this question: what happens to the user when a part of the system fails, and how does the system recover? The model has two parts. The interaction model lists the 6 most important interactions between components and the settings that protect them. The failure model is a Resilience Modeling and Analysis (RMA) workbook. It lists 18 failure modes (3 for each interaction) with the effect, the risk, the detection, the mitigation and the recovery.

The design follows five rules:

1. **Do not lose a committed fact.** A change is in PostgreSQL, and the event is in the outbox in the same transaction.
1. **Fail fast and tell the client.** Timeouts are short and nested: an outer limit is longer than the calls inside it ([section 5.1](#51-timeouts-retries-and-backoff)). A failed call returns a problem details body with `Retry-After` ([error handling design](03-error-handling.md)).
1. **Degrade, do not stop.** When a non-critical part fails (notifications, analytics, cache), the core flows (claim, publish, trade) continue.
1. **Make every retry safe.** Writes are idempotent or protected by state checks ([concurrency patterns](04-concurrency.md), CS-4).
1. **Isolate failures.** One database per service and one connection pool per dependency. A circuit breaker protects each synchronous HTTP dependency (upstream services, SES, Web Push). The database and Kafka have no breaker (I-3, I-4).

## 2. Interaction model

Each row is one interaction between two components. The criticality shows what the user loses when the interaction fails: `High` stops a core flow, `Medium` lowers the quality, `Low` has no direct user effect. The retry counts, the backoff values and the breaker thresholds are only in [section 5.1](#51-timeouts-retries-and-backoff) and [section 5.2](#52-circuit-breakers).

| ID | Interaction | From → to | Style | Protocol | Criticality | Timeout | Retry | Circuit breaker | Fallback |
|---|---|---|---|---|---|---|---|---|---|
| I-1 | Authenticated API request | SPA → CloudFront → ALB → Edge Gateway → service | Sync | HTTPS/REST | High | 12 s per request at the gateway, 10 s per upstream attempt | `GET` only, after a connection error | One per upstream service | 503 `SERVICE_UNAVAILABLE` with `Retry-After` |
| I-2 | Membership context and rate limit | Edge Gateway → Redis, Organization service | Sync | RESP over TLS, HTTP | High | Redis 50 ms, Organization 2 s | Organization only | Yes, for the Organization service | Per-replica token bucket and a direct Organization call |
| I-3 | Claim transaction | Scheduling service → `scheduling_db` | Sync | SQL over TLS | High | Statement 3 s, lock wait 2 s | None in code. The client retries with the same key. | None. A connection pool limits the load. | 503 `SERVICE_UNAVAILABLE`, also for a lock timeout. 409 only for a business conflict, for example `SLOT_FILLED`. |
| I-4 | Event publication | Outbox relay → Kafka (MSK) | Async | Kafka over TLS | High (for the integration) | Producer delivery timeout 8 s | No limit, with backoff | Not used. The outbox is the buffer. | Events wait in the outbox |
| I-5 | Trade orchestration | Trade service → Scheduling service (REST) and `trade.commands.v1` (Kafka) | Sync and async | HTTP, Kafka | High | 2 s per call, 6 s for the calls of one request | Within the 6 s of the request | Yes | 503 `SERVICE_UNAVAILABLE` with `Retry-After: 30` |
| I-6 | Notification delivery | Notification service → SES, Web Push service, WebSocket | Async | HTTPS, WSS | Medium | 5 s | With backoff, then the dead-letter topic | One per channel | The in-app list in `notification_db` |

## 3. Component interaction diagram

The diagram shows the components and the six interactions. Dashed lines are asynchronous. Each label gives the interaction ID and the protection that matters most.

```mermaid
flowchart LR
  spa["Angular SPA"]
  subgraph edge["Edge"]
    cf["CloudFront + WAF"]
    alb["ALB"]
    gw["Edge Gateway"]
  end
  subgraph eks["Amazon EKS"]
    org["Organization<br/>service"]
    sch["Scheduling<br/>service"]
    trd["Trade<br/>service"]
    ntf["Notification<br/>service"]
    rel["Outbox relay<br/>(Organization, Scheduling, Trade)"]
  end
  redis[("Redis")]
  schdb[("scheduling_db<br/>RDS Multi-AZ")]
  kafka[["Kafka<br/>MSK"]]
  ses["Amazon SES"]
  push["Web Push service"]

  spa -->|"I-1 HTTPS<br/>I-6 WSS"| cf
  cf --> alb --> gw
  gw -->|"I-1 REST<br/>10 s, breaker"| sch
  gw -->|"I-2 RESP<br/>50 ms"| redis
  gw -->|"I-2 REST<br/>2 s, breaker"| org
  sch -->|"I-3 SQL<br/>lock wait 2 s"| schdb
  org --- rel
  sch --- rel
  trd --- rel
  rel -.->|"I-4 acks=all<br/>retry without limit"| kafka
  trd -->|"I-5 REST<br/>2 s, breaker"| sch
  kafka -.->|"I-5 ExecuteTrade<br/>trade.commands.v1"| sch
  kafka -.->|"I-6 events"| ntf
  ntf -->|"I-6 5 s<br/>breaker per channel"| ses
  ntf -->|"I-6 5 s<br/>breaker per channel"| push
  ntf -->|"I-6 WSS push"| gw
```

The WebSocket of I-6 uses the same edge path as I-1: CloudFront, the ALB and the Edge Gateway. The Trade service writes `ExecuteTrade` to its outbox, and its relay publishes the command (I-4).

The next diagram shows the claim flow with the failure points. It uses the interaction IDs.

```mermaid
sequenceDiagram
  autonumber
  participant SPA as Angular SPA
  participant GW as Edge Gateway
  participant R as Redis
  participant SCH as Scheduling service
  participant DB as scheduling_db
  participant REL as Outbox relay
  participant K as Kafka

  SPA->>GW: I-1 POST claim with Idempotency-Key
  GW->>R: I-2 membership and token bucket
  alt Redis down
    GW->>GW: Local bucket, call Organization service
  end
  GW->>SCH: I-1 forward with X-Principal
  SCH->>DB: I-3 BEGIN, locks, INSERT, outbox row, COMMIT
  alt Commit succeeds
    SCH-->>GW: 201 Assignment
    GW-->>SPA: 201 Created
  else Database failover (60 to 120 s)
    DB--xSCH: Connection error
    SCH-->>GW: 503 SERVICE_UNAVAILABLE
    GW-->>SPA: 503 with Retry-After 30
    SPA->>GW: Retry with the same key after Retry-After
    GW->>SCH: I-1 forward
    SCH->>DB: I-3 transaction on the new primary
    SCH-->>GW: 201 Assignment
    GW-->>SPA: 201 Created
  else Failover longer than the SPA retries
    GW-->>SPA: 503 after the last retry
    SPA->>SPA: Show the error with the traceId
  end
  REL->>DB: Read unpublished rows
  REL-)K: I-4 publish, acks=all
  alt Kafka unavailable
    REL->>REL: Keep rows, retry with backoff
  end
```

## 4. Failure model: RMA workbook

### 4.1 How to read the workbook

| Column | Meaning |
|---|---|
| ID | `F-<interaction>.<number>` |
| Failure mode | What breaks |
| Cause | The usual reason |
| Effect | What the user or the system sees when the failure occurs, with the mitigation of the row in place |
| S | Severity of the effect: 1 (minor) to 5 (data loss or security impact) |
| L | Likelihood: 1 (rare) to 5 (weekly) |
| Risk | S × L. 1 to 6 is low, 7 to 12 is medium, 13 to 25 is high. |
| Detection | The signal that shows the failure. O-nn and A-nn are the metrics and the alerts of the [monitoring model](10-monitoring-alerting-model.md). M-nn is a metric of the [analytics model](09-analytics-model.md). "(log)" marks a signal that is only in the logs. It helps the diagnosis, but no alert uses it. |
| Mitigation | The design measure that limits the effect |
| Recovery | How the system or an operator returns to normal |

### 4.2 I-1: Authenticated API request

| ID | Failure mode | Cause | Effect | S | L | Risk | Detection | Mitigation | Recovery |
|---|---|---|---|---|---|---|---|---|---|
| F-1.1 | One Edge Gateway pod crashes or is stopped | Out-of-memory, node loss, deployment | Requests on this pod fail. In-flight requests get 502. The SPA does not retry a 502 ([error handling design](03-error-handling.md), section 6.4), so the user sees an error and repeats the action. | 2 | 4 | 8 | Pod restarts and available replicas (O-06, A-11), 5xx ratio (O-02, A-02) | Minimum 2 replicas across 3 zones. PodDisruptionBudget. Readiness probe. For a planned stop, a `preStop` delay and the ALB readiness gate remove the pod from the target group first. The SPA retries a `GET` or a write with a key after a timeout or a network error ([error handling design](03-error-handling.md), section 6.4). | Kubernetes restarts the pod. The ALB sends traffic to healthy pods in less than 30 s. |
| F-1.2 | An upstream service is slow (for example the Scheduling service) | A slow query, a lock wait, a noisy neighbor | Requests wait up to 10 s until the breaker opens. Pending requests and open sockets pile up. The p95 target is lost (REQ-PERF-001). | 4 | 3 | 12 | Latency p95 (O-01, A-03), breaker state and upstream timeouts (O-15) | Timeout and circuit breaker per upstream. The breaker also counts slow calls ([section 5.2](#52-circuit-breakers)). Bulkhead: a separate connection pool per upstream, so one slow service does not use all connections. Load shedding ([section 5.4](#54-load-shedding)). | The breaker opens, and the gateway returns 503 with `Retry-After`. The breaker closes after a successful half-open probe. |
| F-1.3 | The CloudFront or WAF layer blocks valid traffic | A false positive of a WAF managed rule, or an IP limit hit by a shared office address | Members of one office get 403 or 429 on the first request | 3 | 2 | 6 | WAF blocks (O-04, O-18, A-12), WAF logs (log), support tickets | WAF rule group in `count` mode for 7 days before `block`. The IP limit (2000 per 5 min) is above the use of an office of 200 employees. | An operator adds an exception rule. The team reviews the rule in the next release. |

### 4.3 I-2: Membership context and rate limit

| ID | Failure mode | Cause | Effect | S | L | Risk | Detection | Mitigation | Recovery |
|---|---|---|---|---|---|---|---|---|---|
| F-2.1 | Redis is not available | ElastiCache failover, network fault | No cached membership, no shared rate limit | 3 | 3 | 9 | Redis health (O-14, A-08), Redis client errors of the gateway (O-14) | The gateway calls the Organization service on each request and uses an in-memory bucket per replica. The WAF IP limit stays active. | Automatic failover in about 30 s. The cache fills again in 60 s. |
| F-2.2 | A stale membership in the cache | Lost `MemberDeactivated` or `MembershipChanged` event, consumer lag | A deactivated member keeps access for up to 60 s | 5 | 2 | 10 | Consumer lag of the `edge-gateway` group (O-10, A-05), time from `MemberDeactivated` to the cache delete (log) | TTL of 60 s. The Organization service sets the status first, then calls Cognito to sign the user out. | The TTL ends the stale entry. The operator deletes the key for an urgent case. |
| F-2.3 | The Organization service is not available and the cache has no entry | Deployment, database failover | Members without a cache entry get 503 at once. After the 60 s TTL, no member has an entry. Then all API requests fail with 503 until the Organization service recovers. | 4 | 2 | 8 | Gateway 503 ratio and Organization 5xx (O-02, A-02), breaker state (O-15), synthetic probe (O-16, A-01) | Breaker. Cache TTL 60 s. A retry of the membership call ([section 5.1](#51-timeouts-retries-and-backoff)). The Organization service has minimum 2 replicas. | The service recovers. Members retry. |

### 4.4 I-3: Claim transaction

| ID | Failure mode | Cause | Effect | S | L | Risk | Detection | Mitigation | Recovery |
|---|---|---|---|---|---|---|---|---|---|
| F-3.1 | RDS Multi-AZ failover | Planned maintenance or a zone fault | All reads and writes of the service fail for 60 to 120 s | 4 | 2 | 8 | Database connections (O-07), 503 ratio (O-02, A-02), database connection errors (log), RDS failover event (log) | The service returns 503 `SERVICE_UNAVAILABLE` with `Retry-After: 30` on a database connection error. The SPA retries with the same `Idempotency-Key` ([error handling design](03-error-handling.md), section 6.4). These retries cover about 90 to 104 s. A longer failover ends with an error that has a `traceId`, and the user tries again. No data is lost, because the standby is synchronous (RPO 0). The pool reconnects. Consumers pause their partitions ([section 5.6](#56-errors-of-internal-calls-and-consumers)). | Automatic. The DNS name of the instance points to the new primary. |
| F-3.2 | Lock timeout or deadlock | Many claims for one shift | One request waits for more than 2 s, or the database ends it | 3 | 3 | 9 | Lock waits and deadlocks (O-08), claim outcome `SERVICE_UNAVAILABLE` (O-03), 503 ratio on claims (O-02) | Fixed lock order (shift, then employee week). `lock_timeout` 2 s. The service maps a lock timeout (`55P03`) to 503 `SERVICE_UNAVAILABLE` with `Retry-After: 1`, and a deadlock (`40P01`) to 503 `SERVICE_UNAVAILABLE` ([concurrency patterns](04-concurrency.md), section 2.3). | The client retries with the same key. |
| F-3.3 | The connection pool is exhausted | A slow query or a traffic burst | New requests wait, then fail with 503 | 4 | 2 | 8 | Database connections (O-07, A-07), latency p95 (O-01, A-03), pool wait time (O-07) | Pool size 20 per pod. Statement timeout 3 s. HPA on CPU. Queue limit of 50 requests, after that the service sheds load with 503. | HPA adds pods. The operator checks the slow query. |

### 4.5 I-4: Event publication

| ID | Failure mode | Cause | Effect | S | L | Risk | Detection | Mitigation | Recovery |
|---|---|---|---|---|---|---|---|---|---|
| F-4.1 | Kafka is not available | MSK broker loss below `min.insync.replicas`, or a network fault | No event is published. Notifications and analytics stop. The API continues. | 3 | 2 | 6 | Outbox lag (O-09, A-04), broker health (O-13, A-10), publish errors (O-09) | The outbox keeps the events. The relay retries with backoff ([section 5.1](#51-timeouts-retries-and-backoff)). Writes still succeed. | Kafka recovers. The relay publishes the backlog in order. |
| F-4.2 | The relay stops after the send and before the update | A crash or a Lease loss | The relay sends the same rows again. Consumers see duplicates. | 2 | 3 | 6 | Duplicates that the consumers skip (O-10, result `duplicate`) | At-least-once delivery. Idempotent consumers (`processed_events`, unique `deliveries` key). A Lease alone can have two holders for a short time, for example when the old holder pauses. `FOR UPDATE SKIP LOCKED` in the relay batch stops two holders from sending the same rows at the same time ([concurrency patterns](04-concurrency.md), CS-5). | Automatic. The duplicate is skipped. |
| F-4.3 | The outbox table grows | The relay is stopped for a long time, or a poison row blocks it | Late events. The table and the database grow. | 3 | 2 | 6 | Outbox lag (O-09, A-04), free storage (O-07, A-07), failed attempts of one row (O-09, A-04) | The relay skips nothing. It logs each failed attempt with the `id` of the row. A blocked row makes the outbox lag grow, so A-04 fires after 60 s. A-04 also fires when one row has more than 4 failed attempts. | An operator fixes the row or the topic, and the relay continues. Cleanup deletes the published rows after 7 days. |

### 4.6 I-5: Trade orchestration

| ID | Failure mode | Cause | Effect | S | L | Risk | Detection | Mitigation | Recovery |
|---|---|---|---|---|---|---|---|---|---|
| F-5.1 | The Scheduling service does not answer a synchronous call | Slow or down service | API-09, API-10 and API-11 return 503. No partial state, because the Trade service checks first and then writes. | 3 | 3 | 9 | Breaker state (O-15), 503 ratio on `/trade-requests` (O-02) | Timeout, retry and request deadline of [section 5.1](#51-timeouts-retries-and-backoff). The "place trade lock" call is idempotent. Breaker with `Retry-After: 30`. | The user retries. The breaker closes. |
| F-5.2 | `ExecuteTrade` is lost or not processed | Kafka outage, consumer crash, a poison message | A trade request stays in `EXECUTING`. The trade locks stay. | 4 | 2 | 8 | Trade requests in `EXECUTING` for more than 5 min (O-17, A-09), new DLQ messages (O-11, A-06) | The outbox holds the command. The consumer is idempotent. A trade lock stops to count at `trade_lock_expires_at` (the `expiresAt` of the request), so it cannot block an assignment for longer than the trade TTL ([concurrency patterns](04-concurrency.md), CS-3). | Replay `ExecuteTrade` from the DLQ. If a repair is not possible, an operator runs the trade abort procedure ([section 7.3](#73-stuck-trade-requests)). The trade expiry job does not change a request in `EXECUTING`. |
| F-5.3 | The pivot transaction fails (for example a new overlap) | A change between acceptance and execution | `TradeExecutionFailed`. The saga must compensate. | 3 | 3 | 9 | Trade expiry and failure rate (M-12), pivot errors (log) | Saga compensation: `ReleaseTradeLocks`, status `FAILED`, notification to both employees. The pivot transaction is atomic, so no half-trade exists ([concurrency patterns](04-concurrency.md), CS-3). | Automatic. The employees create a new request. |

### 4.7 I-6: Notification delivery

| ID | Failure mode | Cause | Effect | S | L | Risk | Detection | Mitigation | Recovery |
|---|---|---|---|---|---|---|---|---|---|
| F-6.1 | Amazon SES is throttled or not available | SES quota, region fault, a bad domain reputation | Emails are late. An email that fails all attempts waits in the dead-letter topic for a replay. | 2 | 3 | 6 | Email failure rate, bounces and complaints (O-12, A-13), breaker state (O-15), new DLQ messages (O-11, A-06) | Retries of the `deliveries` row ([section 5.1](#51-timeouts-retries-and-backoff)). A circuit breaker for the email channel: while it is open, the email rows wait as `PENDING`. After the last attempt, the row is `FAILED` and the event goes to the dead-letter topic. The in-app notification is not affected. | SES recovers. The operator replays the dead-letter messages ([section 7.1](#71-replay-of-a-dead-letter-topic), path (a)). |
| F-6.2 | The Web Push service rejects or delays messages | Vendor outage, invalid subscription (404 or 410) | A push message is not delivered | 2 | 4 | 8 | Push failure rate and failed deliveries with 404 or 410 (O-12), breaker state (O-15) | The service deletes a subscription on 404 or 410. Retries of the `deliveries` row ([section 5.1](#51-timeouts-retries-and-backoff)). Circuit breaker. In-app delivery is independent. | Automatic. The browser creates a new subscription at the next visit. |
| F-6.3 | Consumer lag grows after a large publication or a replica loss | A burst of 200 notifications, a slow channel, or too few consumers | Notifications arrive after 60 s (REQ-PERF-002) | 3 | 3 | 9 | Consumer lag (O-10) and p95 delivery time (O-12), both in A-05 | HPA on Kafka consumer lag, up to 12 replicas (one per partition). The unique `deliveries` key stops duplicates after a restart. | The HPA adds replicas. The backlog ends. |

### 4.8 Risk summary

| Risk level | Failure modes |
|---|---|
| High (13 to 25) | None after the mitigations |
| Medium (7 to 12) | F-1.1, F-1.2, F-2.1, F-2.2, F-2.3, F-3.1, F-3.2, F-3.3, F-5.1, F-5.2, F-5.3, F-6.2, F-6.3 |
| Low (1 to 6) | F-1.3, F-4.1, F-4.2, F-4.3, F-6.1 |

The risk values are the residual risk, after the mitigation in the workbook. The failure tests in [section 8](#8-failure-tests) cover the medium risks of the core flows, for example F-1.2, F-3.1 and F-5.2.

## 5. Resiliency settings

### 5.1 Timeouts, retries and backoff

The [architecture](02-architecture.md), section 6.2, gives the first values. These are the final values. The retry values of this model are only in this table. The other sections refer to it. The client retries of the SPA are in the [error handling design](03-error-handling.md), section 6.4.

| Call | Connect timeout | Request timeout | Retries | Backoff | Retry budget |
|---|---|---|---|---|---|
| Edge Gateway → service | 1 s | 10 s per attempt, inside the request deadline of 12 s | 1, `GET` only, and only after a connection error | 100 ms with jitter | At most 10 % of the requests to an upstream are retries |
| Edge Gateway → Organization (membership) | 500 ms | 2 s | 1 | 100 ms with jitter | Same |
| Edge Gateway → Redis | 50 ms | 50 ms | 0 | — | — |
| Trade → Scheduling (internal) | 500 ms | 2 s per call. 6 s for all internal calls of one request. | 1, only when at least 2 s of the 6 s remain | 100 ms with jitter | Same |
| Service → PostgreSQL | 2 s | Statement 3 s, lock wait 2 s | 0 in code. One reconnect by the pool. | — | — |
| Relay → Kafka | — | Delivery 8 s | No limit. The relay sends the batch again. | 100 ms to 10 s, exponential | — |
| Consumer, one message | — | 30 s | 4 (5 attempts) for an error of the message. No limit for an outage of the own database ([section 5.6](#56-errors-of-internal-calls-and-consumers)). | 1 s, 2 s, 4 s, 8 s | Then the dead-letter topic |
| Notification → SES, Web Push (one `deliveries` row) | 1 s | 5 s | 4 (5 attempts). No retry after 404 or 410 from a push service. | 1 s, 2 s, 4 s, 8 s | Then the row is `FAILED`, and the event goes to the dead-letter topic ([concurrency patterns](04-concurrency.md), CS-5) |

A retry budget stops a retry storm: when more than 10 % of the calls to one upstream are retries, the client stops the retries for 10 s.

**Deadline chain.** The timeouts are nested. An outer limit is longer than the worst case of the calls inside it:

1. The SPA waits 15 s for one attempt ([error handling design](03-error-handling.md), section 6.4).
1. The Edge Gateway gives each request a deadline of 12 s. The membership lookup (I-2) and the upstream call share this deadline. Each call uses the smaller of its own timeout and the remaining time. When the deadline ends, the gateway returns 503 `SERVICE_UNAVAILABLE` with `Retry-After`.
1. The upstream service has 10 s for one attempt. The Scheduling service ends a statement after 3 s.
1. The Trade service gives the internal calls of one request a total of 6 s. It does not start a retry when less than 2 s remain. Then it returns 503 `SERVICE_UNAVAILABLE` with `Retry-After: 30`.
1. One internal call has a timeout of 2 s. A Scheduling statement can continue after the Trade service stops waiting. A retry is still safe, because the internal calls are read-only or idempotent for the same `tradeRequestId`.

**Relay and the database session.** The relay waits for the Kafka acks inside its batch transaction ([concurrency patterns](04-concurrency.md), CS-5). Thus its delivery timeout (8 s) is shorter than the `idle_in_transaction_session_timeout` of 10 s ([concurrency patterns](04-concurrency.md), section 2.3). After a timeout, the relay rolls back and sends the batch again with backoff.

### 5.2 Circuit breakers

| Breaker | Opens when | Half-open after | Probe | Effect while open |
|---|---|---|---|---|
| Gateway → each upstream service | 50 % failed or slow calls in the last 20 calls, or 10 consecutive timeouts. A call slower than 2 s is slow. | 30 s | 3 calls | 503 `SERVICE_UNAVAILABLE`, `Retry-After: 30` |
| Gateway → Organization | Same | 30 s | 3 calls | Use the cache. 503 for a miss. |
| Trade → Scheduling | 50 % failures in the last 20 calls, or 10 consecutive timeouts | 30 s | 3 calls | 503 with `Retry-After: 30` |
| Notification → SES | 50 % failures in the last 20 calls | 60 s | 2 calls | The email senders stop taking `EMAIL` rows. The rows stay `PENDING` in `deliveries`. The Kafka consumer, the in-app channel and Web Push continue. |
| Notification → Web Push | Same | 60 s | 2 calls | The push senders stop taking `WEB_PUSH` rows. The rows stay `PENDING`. |

A breaker counts timeouts, connection errors and 5xx responses as failures. It also counts a throttling response of SES or of a push service. Other 4xx responses are business results, not failures: for example 409 `ASSIGNMENT_LOCKED` or 404 `RESOURCE_NOT_FOUND` from the Scheduling service, or 410 from a push service for an expired subscription.

### 5.3 Bulkheads

| Resource | Isolation |
|---|---|
| Databases | One RDS instance per service. A heavy analytics query cannot slow a claim. |
| Connection pools | One pool per dependency in each service (database, Redis, each upstream). A slow dependency cannot use the other pools. |
| Kafka consumers | One consumer group per service. A slow consumer does not slow the others. |
| Kubernetes | CPU and memory requests and limits per pod. Separate Deployments for each service. A PodDisruptionBudget per service. |
| Channels | A separate circuit breaker and worker pool per notification channel |

### 5.4 Load shedding

The Edge Gateway sheds load in this order, before the services fail:

1. The AWS WAF IP limit (2000 requests per 5 min) blocks abusive IP addresses.
1. The token buckets of the user return 429 `RATE_LIMITED` ([architecture](02-architecture.md), section 9.3).
1. When more than 200 requests wait for an upstream, the gateway returns 503 for new `GET` requests of low priority (`analytics`) first.

Result: claims, trade operations and publications keep their capacity as long as possible.

### 5.5 Behavior during infrastructure failures

| Failure | What happens | User effect | Recovery time |
|---|---|---|---|
| One pod fails | Kubernetes starts a new pod. Other replicas serve the traffic. | None or one failed request | Less than 30 s |
| One node fails | Pods move to other nodes. The 3-zone spread keeps at least one replica. | A short rise in latency | 1 to 3 min |
| One Availability Zone fails | Traffic goes to the other 2 zones. RDS fails over. MSK keeps 2 of 3 brokers. | Reads and writes of a service whose primary database was in the failed zone fail up to 120 s (RDS), then continue | 2 to 5 min |
| RDS Multi-AZ failover | The standby becomes the primary. The DNS name changes. Consumers of the service pause their partitions and continue after the failover. No message goes to the DLQ ([section 5.6](#56-errors-of-internal-calls-and-consumers)). | 503 on reads and writes of one service for 60 to 120 s | 1 to 2 min |
| MSK broker loss | A new leader per partition. With 2 of 3 brokers, `min.insync.replicas=2` still holds. | None. A second loss stops publication (F-4.1). | Seconds to minutes |
| ElastiCache failover | A replica becomes the primary. | Fallback paths (F-2.1). Idempotency still holds, because the stored response is in PostgreSQL. In-app messages are only stored in `notifications` and are not pushed. The SPA loads them with `GET /me/notifications` when the WebSocket connects again. The email senders wait, because they get no token from `throttle:ses`. | About 30 s |
| Cognito not available | Valid tokens keep working until they expire (15 min). Sign-in and refresh fail. | No new sign-in | Depends on AWS |
| Region failure | Not covered in v1 | Full outage | No RTO in v1. Manual rebuild in `eu-west-1` ([section 6](#6-recovery-objectives)). |

### 5.6 Errors of internal calls and consumers

The [error handling design](03-error-handling.md) covers the public API. This section covers the internal calls between services and the Kafka consumers.

**Internal calls (Trade → Scheduling).** The `/internal/**` endpoints return RFC 9457 problem details with a `code` from the catalogue ([error handling design](03-error-handling.md), section 5). A 4xx response does not open the breaker ([section 5.2](#52-circuit-breakers)). The Trade service maps the internal result to the public response of API-09, API-10 and API-11:

| Internal result | Public response |
|---|---|
| 409 `ASSIGNMENT_LOCKED` | 409 `ASSIGNMENT_LOCKED` |
| 404 `RESOURCE_NOT_FOUND` | 404 `RESOURCE_NOT_FOUND` |
| 403 `NOT_RESOURCE_OWNER` | 403 `NOT_RESOURCE_OWNER` (API-09) |
| 422 with violations of the trade validation | 422 `LABOR_RULE_VIOLATION`, `POSITION_NOT_QUALIFIED` or `TRADE_POSITION_MISMATCH`, as the operation documents it ([error handling design](03-error-handling.md), section 9) |
| Timeout, connection error, 5xx, or an open breaker | 503 `SERVICE_UNAVAILABLE` with `Retry-After: 30` |

**Kafka consumers.** A poll returns up to 200 records ([data model](05-data-model.md), section 8). The consumer processes each event in its own database transaction. Thus a failed event does not roll back the other events of the poll. The consumer reacts to an error by its class:

| Error class | Examples | Reaction |
|---|---|---|
| Outage of the own database | RDS failover, connection errors | The consumer pauses the partition and retries until the database is available again. No message goes to the dead-letter topic ([concurrency patterns](04-concurrency.md), CS-5). |
| Error of the message | Invalid payload, unknown `schemaVersion`, a bug in the handler | Retries of [section 5.1](#51-timeouts-retries-and-backoff). Then the consumer writes the message to `<topic>.dlq` with the error in the record headers. It commits the offset, and the partition continues. |
| Duplicate | The `eventId` is in `processed_events` | The consumer skips the event (F-4.2). |

A failed email or push delivery is not a consumer error. The channel sender retries the `deliveries` row. After the last attempt, it writes the event to the dead-letter topic with the recipient and channel headers (CS-5).

**Consumer liveness.** A backoff does not block the poll loop. The consumer pauses the partition, seeks back to the failed offset and resumes the partition after the backoff. Thus heartbeats and polls continue, and the group does not rebalance (`session.timeout.ms` 10 s, `max.poll.interval.ms` 300 s). The slowest normal event, the fan-out of a publication, takes about 0.5 s (CS-5). Thus a poll of 200 records stays below `max.poll.interval.ms`.

## 6. Recovery objectives

| Objective | Value | Basis |
|---|---|---|
| Availability | 99.9 % per month (REQ-AVAIL-001) | 43 min of downtime in 30 days |
| RPO, zone failure | 0 for committed data | Synchronous Multi-AZ replication |
| RPO, operator error or data corruption | 5 min | RDS automated backups in `eu-central-1` (7 days, point-in-time recovery). RDS uploads the transaction log every 5 min. |
| RPO, region failure | 15 min (target, not tested in v1) | RDS cross-Region automated backups replication copies the snapshots and the transaction logs to `eu-west-1` (7 days, KMS key in `eu-west-1`). The replication delay of the transaction logs sets the RPO. |
| RTO, pod, node or zone failure | Less than 5 min | Automatic |
| RTO, RDS failover | Less than 2 min | Multi-AZ |
| RTO, restore of one database from backup | 1 h | Point-in-time restore, then the application checks |
| RTO, region failure | No RTO in v1 (manual rebuild) | A manual rebuild in `eu-west-1` is possible. The list below shows what it needs. |
| Kafka data after a full MSK loss | Not restored | The outbox rows of the last 7 days can be published again. Consumers are idempotent. |

Both backup copies keep 7 days. Thus personal data stays in a backup for at most 7 days after its deletion.

A rebuild after a region failure needs these items ([deployment model](08-deployment-model.md), section 9.2):

- **Databases.** Restore each database in `eu-west-1` from the replicated automated backups.
- **Infrastructure.** S3 replicates the Terraform state bucket to `eu-west-1`. Apply the Terraform stack in `eu-west-1`.
- **Container images.** ECR replicates the images to `eu-west-1`.
- **Secrets.** Secrets Manager replicas of the `X-Principal` signing key and the VAPID key in `eu-west-1`. Without the same VAPID key, the restored push subscriptions do not work.
- **Identity.** A new Cognito user pool. Cognito cannot copy users with their passwords. The team imports the users, forces a password reset and a new TOTP enrollment, and maps the old `sub` values to the new ones by email.
- **Email.** A verified SES identity with production access in `eu-west-1`.

## 7. Recovery procedures

### 7.1 Replay of a dead-letter topic

1. Alert A-06 shows new messages in `<topic>.dlq` (O-11).
1. Read the first message and its error in the logs. Use the `traceId` from the envelope.
1. Fix the cause (a bug, a missing replica row, a bad payload, an SES or push outage).
1. Start the replay job. The job chooses the path from the Kafka record headers of each message:
   - **Path (a), failed delivery.** The message has the recipient and channel headers (CS-5). The job sets the matching `deliveries` row in `notification_db` from `FAILED` back to `PENDING` with 0 attempts. The channel senders then deliver it again. The job does not reset a delivery that failed with 404 or 410, because the service deleted that subscription.
   - **Path (b), handler failure.** The message has no recipient and channel headers. The job publishes it again to the source topic with the same `eventId`. The consumer group that failed processes it. The other groups skip it, because their `processed_events` has the `eventId`.
1. Mark each message that needs no replay as resolved in the replay log. The job writes the replayed messages to the same log.
1. Check that each DLQ message since the start of the incident is replayed or resolved in the replay log. The DLQ keeps messages for 14 days, so the team has time to fix the cause.
1. Check that O-11 shows no new DLQ message for 15 min.

### 7.2 Restore after an operator error or data corruption

1. Stop the writes of the affected service (scale to 0 replicas).
1. Restore the database to a new instance at the time before the error (point-in-time recovery).
1. Compare the data. Copy the needed rows or switch the service to the restored instance.
1. Reconcile the other services. Find the `outbox` rows of the old instance with a `created_at` after the restore point. The consumers applied these events already. For each event and each consuming service, choose one action. Use a compensating event, a new sync of the replica from the restored data, or a rebuild of the derived data. A replay or the rollup does the rebuild ([data model](05-data-model.md), section 9). For a restore of `trade_db` or `scheduling_db`, check that each trade request in `EXECUTING` or `APPROVED` agrees with the owners in `assignments`. Do not publish the old rows again: the relay of the restored instance publishes its own unpublished rows automatically.
1. If the restored database holds replicas or read models, set the offset of the consumer group of the service to the restore point (Kafka offset by timestamp). The consumer then reads the events after the restore point again ([data model](05-data-model.md), section 9).
1. Start the service and run the invariant queries of REQ-REL-001.

For `analytics_db`, restore its own RDS backup and replay the last 7 days from Kafka. The Analytics service does not read the databases of other services.

### 7.3 Stuck trade requests

1. Alert A-09 fires: a trade request is in `EXECUTING` for more than 5 min (O-17).
1. Check `trade.commands.v1`, the consumer lag of the `scheduling-service` group (O-10) and the DLQ.
1. If `ExecuteTrade` waits in the topic, find why the Scheduling consumer does not process it and repair the cause. If the Scheduling service is down, follow runbook R-1 of the [monitoring model](10-monitoring-alerting-model.md).
1. If `ExecuteTrade` is in the DLQ, fix the cause and replay the command ([section 7.1](#71-replay-of-a-dead-letter-topic), path (b)). The pivot transaction is idempotent for the same request.
1. If a repair is not possible, and `ExecuteTrade` is in the DLQ or no longer waits in `trade.commands.v1`, run the trade abort procedure. The Trade service sets the request from `EXECUTING` to `FAILED` with the reason `OPERATOR_ABORT`. In the same transaction, it writes `trade_request_transitions`, and it writes `TradeFailed` and `ReleaseTradeLocks` to the outbox. This is the `EXECUTING` → `FAILED` compensation of CS-3 ([concurrency patterns](04-concurrency.md)).

The trade expiry job does not change a request in `EXECUTING`. A later `ExecuteTrade` for an aborted request fails, because its trade locks are released.

## 8. Failure tests

The pipeline runs FT-1, FT-4, FT-6 and FT-8 in the staging environment before each release. The team runs the other tests before each major release. The tests use AWS Fault Injection Service for the infrastructure faults and a k6 load of 200 requests/s.

| ID | Failure | Method | Expected result | Failure modes |
|---|---|---|---|---|
| FT-1 | Stop one pod of each service | `kubectl delete pod` during the load test | Less than 0.1 % of the responses are 5xx in the next 5 min (REQ-AVAIL-001) | F-1.1 |
| FT-2 | Slow upstream | Inject a 5 s delay into the Scheduling service | The gateway → Scheduling breaker counts the slow calls and opens. While it is open, the gateway returns 503 `SERVICE_UNAVAILABLE` with `Retry-After: 30` at once. The Trade → Scheduling breaker opens after its timeouts, and API-09 to API-11 return 503. Routes of the other services are not affected. | F-1.2, F-5.1 |
| FT-3 | Redis failover | Fault Injection Service: ElastiCache failover | The API continues. Claims keep the idempotency guarantee. | F-2.1 |
| FT-4 | RDS Multi-AZ failover | Reboot with failover | 503 for at most 120 s. After that, claims work. No duplicate assignment. No message goes to the DLQ. The invariant queries find 0 violations. | F-3.1 |
| FT-5 | Kafka outage | A network ACL entry that denies port 9098 (MSK) in the private data subnets for 10 min. A network ACL stops open connections at once. A security group change does not. | The API still answers. The outbox lag grows. After the end, the backlog publishes in order and no notification is sent twice. | F-4.1, F-4.2 |
| FT-6 | Poison message | Publish an invalid event | After the retries of [section 5.1](#51-timeouts-retries-and-backoff), the message goes to the DLQ, and A-06 fires. Other messages continue. | F-5.2, F-6.3 |
| FT-7 | SES failure | A Kubernetes NetworkPolicy that denies egress from the `notification-service` pods to the IP addresses of the SES endpoint, for 10 min | The email breaker opens. The email rows stay `PENDING`. In-app and push notifications continue. | F-6.1 |
| FT-8 | Rolling deployment | Deploy each service during the load test | No 5xx because of the deployment | F-1.1 |

## 9. Related documents

| Document | Content |
|---|---|
| [Architecture](02-architecture.md) | Components, communication, first timeouts and breakers |
| [Concurrency patterns](04-concurrency.md) | Locks, saga, idempotency, jobs |
| [Error handling design](03-error-handling.md) | The 503 and 409 responses, the error code catalogue and the client retries |
| [Data model](05-data-model.md) | Consensus, replication, batching, retention |
| [Deployment model](08-deployment-model.md) | Zones, replicas, backups, the rebuild in another region |
| [Analytics model](09-analytics-model.md) | M-12, the trade expiry and failure rate |
| [Monitoring and alerting model](10-monitoring-alerting-model.md) | The metrics (O-nn) and alerts (A-nn) that detect the failures, runbooks |
