# Shift Happens monitoring and alerting model

| Item | Value |
|---|---|
| Deliverable | 12. Monitoring and alerting model |
| Version | 1.1 |
| Date | 2026-11-30 |
| Authors | Shift Happens team, Faculty of Applied Mathematics and Informatics, Ivan Franko National University of Lviv |
| Related documents | [Architecture](02-architecture.md), section 9.4 · [Deployment model](08-deployment-model.md) · [Resiliency model](06-resiliency-model.md) · [Analytics model](09-analytics-model.md) |

**Revision history**

| Version | Date | Author | Change |
|---|---|---|---|
| 1.0 | 2026-11-14 | Shift Happens team | First release for deliverable 12. |
| 1.1 | 2026-11-30 | Shift Happens team | Review fixes: one claim outcome list in O-03, availability SLI with the 5xx responses of the ALB and CloudFront (section 5.3), outbox lag measured outside the relay, new-message count for the dead-letter topics, tail sampling in an ADOT gateway, routing through `alerts-p1`, `alerts-p2` and `alerts-p3`, analytics reconciliation in O-17 and A-15, job and rate limit policy names, measurable A-08 and A-13 conditions, trade abort in R-4, runbook steps as numbered lists. |

## Contents

1. [Summary](#1-summary)
1. [Monitoring: operational metrics](#2-monitoring-operational-metrics)
1. [How the metrics are collected](#3-how-the-metrics-are-collected)
1. [Dashboards](#4-dashboards)
1. [Alerting: thresholds](#5-alerting-thresholds)
1. [Alert routing and severity](#6-alert-routing-and-severity)
1. [Mitigation plan for the most critical alerts](#7-mitigation-plan-for-the-most-critical-alerts)
1. [Related documents](#8-related-documents)

## 1. Summary

The monitoring model tells the team if the system is healthy. It has two parts. Monitoring is the list of 18 operational metrics with their dimensions, the infrastructure resource that each metric describes, and the way the system collects it. Alerting is the list of 15 alert rules with minimum and maximum values, the alert type and severity, and a mitigation plan for the most critical ones.

The course asks for 10 to 15 operational metrics and 5 to 10 alert rules. The core set has 15 metrics (O-01 to O-07, O-09 to O-13, O-15 to O-17) and 10 alert rules (A-01 to A-07, A-09, A-10, A-14). The other 3 metrics (O-08, O-14, O-18) and 5 alert rules (A-08, A-11, A-12, A-13, A-15) are extra. They give more detail for the failure modes of the [resiliency model](06-resiliency-model.md).

The model measures the infrastructure and the technical behavior of the services. The business metrics (coverage M-03 and M-04, time to fill M-05, claims M-06 and M-07, trades M-08 to M-12) are in the [analytics model](09-analytics-model.md).

The model supports these targets of the [SRS](01-srs.md):

| Requirement | Target | Where the model covers it |
|---|---|---|
| REQ-PERF-001 | p95 latency 300 ms for reads and 500 ms for writes at 200 requests/s | O-01, A-03 |
| REQ-PERF-002 | 95 % of in-app notifications within 60 s | O-12, A-05 |
| REQ-AVAIL-001 | 99.9 % monthly availability | O-02, O-16, A-01, A-02, A-14, availability SLI ([section 5.3](#53-availability-sli-and-burn-rate)) |
| REQ-REL-001 | No double booking | O-03 |
| REQ-OBS-001 | Every error has a `traceId` | Section 3 |

## 2. Monitoring: operational metrics

### 2.1 Table

| ID | Metric | Dimensions | Infrastructure resource | Source and collection | Interval |
|---|---|---|---|---|---|
| O-01 | Request latency (p50, p95, p99) | service, route (`operationId`), HTTP method | Edge Gateway pods, ALB | OpenTelemetry histogram `http.server.request.duration`, then CloudWatch. ALB `TargetResponseTime` as a cross-check. | 1 min |
| O-02 | Request rate and error ratio (4xx and 5xx) | service, route, status, problem `code` | Edge Gateway pods, ALB, CloudFront `api.` distribution | Count of the OpenTelemetry histogram `http.server.request.duration`, by `http.response.status_code` and problem `code`. ALB `RequestCount`, `HTTPCode_Target_5XX_Count` and `HTTPCode_ELB_5XX_Count` (5xx that the ALB generates). CloudFront `Requests` and `5xxErrorRate` of the `api.` distribution. [Section 5.3](#53-availability-sli-and-burn-rate) gives the availability SLI. | 1 min |
| O-03 | Claim attempts by outcome (conflicts and lock timeouts) | service, outcome (`CREATED`, `SLOT_FILLED`, `ASSIGNMENT_OVERLAP`, `SHIFT_ALREADY_STARTED`, `LABOR_RULE_VIOLATION`, `POSITION_NOT_QUALIFIED`, `LOCATION_SCOPE_DENIED`, `RESOURCE_NOT_FOUND`, `SERVICE_UNAVAILABLE`, `OTHER`) | Scheduling pods, `scheduling_db` | OpenTelemetry counter `claim_attempts_total{outcome}` of the Scheduling service. PostgreSQL log events with SQLSTATE `55P03` (lock timeout), counted by a CloudWatch Logs metric filter. See the [notes](#22-notes). | 1 min |
| O-04 | Rate limit rejections (429) | policy (`claims`, `trades`, `invitations`, `analytics`, `default`) | Edge Gateway, ElastiCache | OpenTelemetry counter `rate_limit_rejections_total{policy}` of the Edge Gateway: 429 `RATE_LIMITED` and 429 `INVITATION_QUOTA_EXCEEDED`. WAF `BlockedRequests` for the IP rate rule. | 1 min |
| O-05 | Pod CPU and memory use | service, pod, node, zone | EKS nodes and pods | Container Insights for EKS (kubelet metrics) | 1 min |
| O-06 | Pod restarts and available replicas | service, reason (`OOMKilled`, `Error`) | EKS | Container Insights, `kube_deployment_status_replicas_available` | 1 min |
| O-07 | Database CPU, connections, free storage, latency and pool wait | database, instance, zone, service | Amazon RDS (5 instances), connection pool of each service | CloudWatch `CPUUtilization`, `DatabaseConnections`, `FreeStorageSpace`, `ReadLatency`, `WriteLatency`. Enhanced Monitoring and Performance Insights. OpenTelemetry gauges `db_pool_wait_seconds` and `db_pool_connections{state}` (`active`, `idle`) of each service. | 1 min |
| O-08 | Database lock waits and deadlocks | database | `scheduling_db`, `trade_db` | Performance Insights wait events of the `Lock` type. PostgreSQL `deadlocks` counter in `pg_stat_database`, read by each service every 30 s. | 30 s |
| O-09 | Outbox lag (age of the oldest unpublished row) and publish errors | service | Service databases, outbox relay | Custom gauge `outbox_lag_seconds`. A timer in every replica of the service runs `SELECT now() - min(created_at) FROM outbox WHERE published_at IS NULL` every 15 s. The timer is separate from the relay and does not need the Lease, so the gauge continues when the relay stops. The alarm uses the maximum over the replicas. The relay writes the counter `outbox_publish_errors_total` and the gauge `outbox_row_attempts_max` (the most failed attempts of one unpublished row). | 15 s |
| O-10 | Kafka consumer lag and duplicates | consumer group, topic | Amazon MSK, consumer pods | CloudWatch MSK metrics `MaxOffsetLag` and `SumOffsetLag` per consumer group and topic. OpenTelemetry counter `consumer_events_total{group,result}` (`processed`, `duplicate`, `failed`) of each consumer. | 1 min |
| O-11 | New dead-letter messages | topic (`<topic>.dlq`) | Amazon MSK, consumer pods | OpenTelemetry counter `dlq_messages_total{topic}`. A consumer adds 1 when it writes a message to `<topic>.dlq`, so the sum over a window is the increase of the end offsets of the DLQ topic. The DLQ topics keep messages for 14 days, so the model counts the new messages, not the messages in the topic. | 1 min |
| O-12 | Notification delivery time (p95) and failure rate | channel (`IN_APP`, `WEB_PUSH`, `EMAIL`), notification type, outcome (`DELIVERED`, `FAILED`) | Notification pods, SES, Web Push services | OpenTelemetry histogram `notification_delivery_seconds` (from `occurredAt`) and counter `notification_deliveries_total{channel,type,outcome}`. The outcome `FAILED` is a delivery that failed after the last attempt. It includes the expired push subscriptions (404 or 410). SES `Reputation.BounceRate` and `Reputation.ComplaintRate`. | 1 min |
| O-13 | MSK broker health | broker, zone | Amazon MSK | CloudWatch `UnderReplicatedPartitions`, `ActiveControllerCount`, `CpuUser`, `KafkaDataLogsDiskUsed` | 1 min |
| O-14 | Redis health | shard, node, client service | Amazon ElastiCache, Redis clients | CloudWatch `EngineCPUUtilization`, `DatabaseMemoryUsagePercentage`, `Evictions`, `CacheHitRate`, `CurrConnections`, `ReplicationLag`. OpenTelemetry counter `redis_client_errors_total{service}` (connection errors and timeouts of the Redis clients). | 1 min |
| O-15 | Circuit breaker state and upstream call outcomes | breaker (`gateway-sch`, `trade-sch`, `ntf-ses`, …), state, outcome | Edge Gateway, Trade and Notification pods | OpenTelemetry gauge `circuit_breaker_state` (0 closed, 1 half-open, 2 open). Counter `upstream_calls_total{breaker,outcome}` (`success`, `timeout`, `error`, `rejected`). | 15 s |
| O-16 | Synthetic availability | probe (`coverage`: `GET /api/v1/locations/{locationId}/analytics/coverage` (API-12) with a test manager; `claim`: `POST /api/v1/shifts/{shiftId}/claims` (API-08) with a test employee) | Public API through CloudFront and ALB | Amazon CloudWatch Synthetics canary in `eu-central-1`, the Region of the system, every 60 s. The canary calls `api.shifthappens.example`, so each request passes CloudFront, the ALB and the Edge Gateway. See the [notes](#22-notes). | 1 min |
| O-17 | Trade requests stuck in `EXECUTING`, job freshness, leader changes and analytics reconciliation | job (`trade-expiry`, `shift-reminders`, `analytics-rollup`), check (`coverage`) | `trade_db`, `notification_db`, `analytics_db`, job pods | Custom gauge `trade_executing_older_than_5m`. Gauge `job_last_success_age_seconds`: a timer in every replica reads the last `finished_at` in `job_runs`, so the gauge does not depend on the leader. Counter `job_leader_changes_total{job}`: the service adds 1 when a replica takes the Lease of the job. Gauge `analytics_reconciliation_diff_ratio{check}`: before the `analytics-rollup` job overwrites the coverage rows (M-03) of the previous local day, it compares them with the values that it recomputes. It writes the largest relative difference of the run ([analytics model](09-analytics-model.md), section 6). | 1 min (reconciliation: each run of `analytics-rollup`) |
| O-18 | Security signals | event type (failed sign-in, `MFA_REQUIRED`, WAF block, `401` rate) | Cognito, WAF, Edge Gateway | Cognito CloudWatch metrics and log events, WAF `BlockedRequests` of the CloudFront web ACL and of the Cognito user pool web ACL, gateway `401` and `403` counters | 1 min |

### 2.2 Notes

**O-03 claim outcomes.** The outcome list of O-03 is the only label set of the counter `claim_attempts_total{outcome}`. The [analytics model](09-analytics-model.md) uses the same list for M-06 and M-07. The M-06 success rate is `CREATED` divided by all attempts. These rules apply:

- A lock timeout in the claim transaction (SQLSTATE `55P03`) gives 503 and counts as `SERVICE_UNAVAILABLE` ([concurrency patterns](04-concurrency.md), CS-1). It is never a 409.
- `OTHER` is every other answer of the Scheduling service, for example 500 `INTERNAL_ERROR` or an idempotency conflict.
- A replay of a stored idempotent response is not a new attempt. The counter does not change.
- The Edge Gateway rejects some claims before they reach the Scheduling service: 429 `RATE_LIMITED` and 400 `IDEMPOTENCY_KEY_MISSING`. These rejections are not claim attempts. O-04 and the gateway status counters of O-02 count them.
- The counter does not count the claims of the synthetic test organization of O-16.

**O-16 probes.** The canary uses a synthetic test organization. The service configuration holds its ID. The `coverage` probe passes when the answer is 200. The `claim` probe claims a test shift far in the future whose slots are all filled. It passes when the answer is 409 `SLOT_FILLED`. Thus it runs the full claim transaction and creates no assignment. Each probe must answer within 5 s.

### 2.3 Metrics by infrastructure layer

| Layer | Metrics | Resources |
|---|---|---|
| Edge | O-01, O-02, O-04, O-16, O-18 | CloudFront, WAF, ALB |
| Compute | O-05, O-06 | Amazon EKS |
| Application | O-03, O-12, O-15, O-17 | Services |
| Data | O-07, O-08, O-09, O-14 | RDS, ElastiCache |
| Messaging | O-10, O-11, O-13 | Amazon MSK |

## 3. How the metrics are collected

| Signal | Path | Details |
|---|---|---|
| Application metrics | OpenTelemetry SDK in each NestJS service, then the AWS Distro for OpenTelemetry (ADOT) agent `adot-collector` (DaemonSet), then CloudWatch | The SDK sends OTLP to the ADOT agent on its node. The `awsemf` exporter of the agent writes the metrics to CloudWatch in the Embedded Metric Format, through the `logs` VPC endpoint. Labels have a fixed list of values, so the cost and the cardinality stay low. No metric label carries an `orgId`, a `locationId` or a member ID. These IDs stay in the logs and traces. The rule also applies to the business counters that the [analytics model](09-analytics-model.md) copies: `claim_attempts_total{outcome}`, `rule_checks_total{rule,result}`, `notification_deliveries_total{channel,type,outcome}` and `notifications_read_total{channel,type}`. |
| AWS service metrics | Amazon CloudWatch (automatic) | RDS, MSK, ElastiCache, ALB, CloudFront, WAF, Cognito and SES publish their metrics without an agent. CloudFront publishes its metrics only in `us-east-1`. Enhanced Monitoring is on for RDS and for MSK (per broker). |
| Cluster metrics | Container Insights for EKS | CPU, memory, restarts and replica counts per pod, node and Deployment |
| Custom gauges from the database | A timer in every replica of the service (every 15 to 60 s) | Outbox lag, stuck trade requests and job freshness. The timer does not need the Lease of the relay or of a job, so the gauge continues when the leader stops. The service writes the gauge through OpenTelemetry. |
| Logs | Structured JSON on `stdout`, then Fluent Bit, then CloudWatch Logs through the `logs` VPC endpoint | Each line has `traceId`, `spanId`, `service` and `orgId`. No emails or tokens. CloudWatch metric filters count `level=error`. |
| Traces | OpenTelemetry SDK, then the `adot-collector` agents (DaemonSet), then the `adot-gateway` (Deployment, 2 replicas), then AWS X-Ray through the `xray` VPC endpoint | The SDK records all spans. The agents forward the spans with the `loadbalancing` exporter by trace ID, so all spans of one trace reach the same `adot-gateway` replica. The `tail_sampling` processor of the gateway keeps every trace with a problem response (4xx or 5xx) or an `ERROR` span, and 5 % of the other traces. Thus X-Ray has the trace of a 409 `SLOT_FILLED`. The `traceId` in a problem details body finds the trace (REQ-OBS-001). |
| Synthetic checks | CloudWatch Synthetics canary in `eu-central-1` | Calls API-12 and the claim operation (API-08) of the public API every 60 s with a test organization (O-16) |
| Alarms | CloudWatch alarms and composite alarms, then Amazon SNS (`alerts-p1`, `alerts-p2`, `alerts-p3`) | See [section 6](#6-alert-routing-and-severity) |

Application metrics use the namespace `ShiftHappens/<service>`. The monitoring stack is part of the Terraform code ([deployment model](08-deployment-model.md)). All environments use the same alarm definitions. The thresholds and the alarm actions are Terraform variables of each environment:

- Only `prod` sends alarms to `alerts-p1`. Thus only `prod` pages the on-call engineer.
- In `dev` and `staging`, all alarms go to the team chat. A-11 uses the replica minimum of the environment (1 in `dev`).
- While the team shuts down `staging`, the canary and the alarm actions of `staging` are off.

## 4. Dashboards

| Dashboard | Audience | Content |
|---|---|---|
| Service health (golden signals) | On-call engineer | Rate, errors, latency and saturation for each service, claim outcomes and circuit breakers (O-01, O-02, O-03, O-05, O-06, O-15) |
| Data and messaging | On-call engineer | O-07 to O-14 (with the notification delivery and the SES rates of O-12), and the jobs (O-17) |
| Edge and security | On-call engineer and security owner | O-04, O-16, O-18, WAF and Cognito charts |
| SLO | Team | Availability (the SLI of [section 5.3](#53-availability-sli-and-burn-rate)), latency (O-01) and notification time (O-12) against the targets, and the remaining error budget (43 min per 30 days) |
| Release | Team | The metrics of one deployment: error ratio, latency and restarts before and after the rollout |

## 5. Alerting: thresholds

### 5.1 How to read the table

| Column | Meaning |
|---|---|
| Condition | The limit and the time window. A maximum limit raises the alert when the value is above it. A minimum limit raises the alert when the value is below it. |
| Type | `Threshold` (fixed limit), `Burn rate` (error budget use), `Absence` (no data or no run), `Anomaly` (change against a baseline) |
| Severity | `P1` critical (page now), `P2` high (team chat with a mention of the on-call engineer), `P3` warning (ticket) |
| Notification | `Page` (SNS topic `alerts-p1`), `Channel` (SNS topic `alerts-p2`), `Ticket` (SNS topic `alerts-p3`). [Section 6](#6-alert-routing-and-severity) gives the routing. |

### 5.2 Alert rules

| ID | Metric | Condition (min or max) | Window | Type | Severity | Notification | First action |
|---|---|---|---|---|---|---|---|
| A-01 | O-16 Synthetic availability | Minimum: success of at least 2 of the last 3 runs of each probe | 3 min | Threshold | P1 | Page | [Runbook R-1](#71-r-1-api-is-down-or-returns-errors) |
| A-02 | O-02 Error ratio (5xx) of the availability SLI | Maximum 5 % with at least 100 requests in the window (P1). Maximum 0.1 % (P3). | 5 min (P1), 15 min (P3) | Threshold | P1 and P3 | Page (P1), ticket (P3) | [Runbook R-1](#71-r-1-api-is-down-or-returns-errors) |
| A-03 | O-01 Latency p95 | Maximum 300 ms for reads and 500 ms for writes (REQ-PERF-001) | 10 min | Threshold | P2 | Channel | Check O-05, O-07 and O-08. See [R-3](#73-r-3-database-problem). |
| A-04 | O-09 Outbox lag and publish errors | Maximum 60 s lag (P2). Maximum 300 s lag (P1). Maximum 4 failed publish attempts for one row (P2). Missing data counts as breaching. | 5 min | Threshold | P2 and P1 | Channel (P2), page (P1) | [Runbook R-2](#72-r-2-events-do-not-flow-outbox-kafka-and-dead-letter-topics) |
| A-05 | O-10 Consumer lag and O-12 Delivery time | Maximum 5 000 messages of lag for 5 min, or p95 delivery time of the `IN_APP` channel above 60 s (REQ-PERF-002) | 5 min | Threshold | P2 | Channel | Check the HPA. See [R-2](#72-r-2-events-do-not-flow-outbox-kafka-and-dead-letter-topics). |
| A-06 | O-11 New dead-letter messages | Maximum 0 new messages in 15 min (P2 for 1 or more). Maximum 50 new messages in 15 min (P1). | 15 min | Threshold | P2 and P1 | Channel (P2), page (P1) | [Runbook R-2](#72-r-2-events-do-not-flow-outbox-kafka-and-dead-letter-topics) |
| A-07 | O-07 RDS CPU, storage, connections | Maximum 80 % CPU for 10 min (P2). Minimum 20 % free storage (P2), 10 % (P1). Maximum 80 % of the connection limit (P2). | 10 min | Threshold | P2 and P1 | Channel (P2), page (P1) | [Runbook R-3](#73-r-3-database-problem) |
| A-08 | O-14 Redis memory, evictions and client errors | Maximum 80 % `DatabaseMemoryUsagePercentage`. Maximum 0 `Evictions` (all keys, per node). Maximum 10 Redis client errors per minute in the Edge Gateway (`redis_client_errors_total`) for 5 min. | 10 min | Threshold | P2 | Channel | Scale the node type or add a shard. Check the key TTLs ([architecture](02-architecture.md), section 7.4). |
| A-09 | O-17 Stuck trade requests | Maximum 0 requests in `EXECUTING` for more than 5 min | 5 min | Threshold | P2 | Channel | [Runbook R-4](#74-r-4-trade-requests-stuck-in-executing) |
| A-10 | O-13 MSK broker health | Minimum 1 active controller. Maximum 0 under-replicated partitions for 5 min. Maximum 85 % disk use. | 5 min | Threshold | P1 | Page | [Runbook R-2](#72-r-2-events-do-not-flow-outbox-kafka-and-dead-letter-topics) |
| A-11 | O-06 Pod health | Minimum 2 available replicas per service: P2 when 1 replica, P1 when 0. Maximum 3 restarts in 10 min (P2). | 5 min | Threshold | P1 and P2 | Page (P1), channel (P2) | Run `kubectl describe pod`. Look for `OOMKilled`. Roll back the last release. |
| A-12 | O-18 Security signals | Maximum 10 times the 7-day baseline of failed sign-ins, `401` or WAF blocks | 10 min | Anomaly | P2 | Channel, with a mention of the security owner | Check the source IP addresses in the WAF logs. Tighten the WAF rule. |
| A-13 | O-12 SES bounce and complaint rates | Maximum 2 % bounce rate (P2), 4 % (P1). Maximum 0.05 % complaint rate (P2), 0.08 % (P1). The metrics are `Reputation.BounceRate` and `Reputation.ComplaintRate`. SES starts a review of the account at 5 % and 0.1 %, so the alert comes before the review. | 1 h | Threshold | P2 and P1 | Channel (P2), page (P1) | Pause bulk invitations. Check the sending domain and the recipient addresses. |
| A-14 | Availability SLI burn rate (O-02) | Burn rate above 14.4 over 1 h and over 5 min (P1). Burn rate above 6 over 6 h and over 30 min (P2). | 1 h and 6 h | Burn rate | P1 and P2 | Page (P1), channel (P2) | [Runbook R-1](#71-r-1-api-is-down-or-returns-errors) |
| A-15 | O-17 Job freshness and analytics reconciliation | Maximum 3 intervals since the last success of a job: 3 min for `trade-expiry`, 15 min for `shift-reminders`, 3 h for `analytics-rollup` (P2). For job freshness, missing data counts as breaching. Maximum 0.5 % reconciliation difference (P3). | 3 intervals (jobs), 1 h (reconciliation) | Absence (jobs), Threshold (reconciliation) | P2 and P3 | Channel (P2), ticket (P3) | Check the Lease holder, `job_fences.max_token` and the last row in `job_runs` ([concurrency patterns](04-concurrency.md), CS-6). For a reconciliation difference, check the consumer lag of the `analytics-service` group (O-10) and the new DLQ messages of its topics (O-11). Then repair the data with a replay ([analytics model](09-analytics-model.md), section 6). |

### 5.3 Availability SLI and burn rate

The availability SLI is the share of the requests of the public API that do not get a 5xx response. A 5xx response counts, whatever layer generates it:

- The Edge Gateway: the 5xx count of O-02.
- The ALB, when no healthy gateway pod answers: `HTTPCode_ELB_5XX_Count`, for example 502 or 503.
- CloudFront, when it cannot reach the ALB: the 5xx count of the `api.` distribution (`5xxErrorRate` × `Requests`) minus the 5xx count of the ALB (`HTTPCode_Target_5XX_Count` plus `HTTPCode_ELB_5XX_Count`).

All requests are the gateway requests plus the 5xx responses that the ALB and CloudFront generate. Thus a full outage of the gateway pods or of the ALB uses the error budget.

The alarms A-02 and A-14 use the gateway part and the ALB part. CloudFront publishes its metrics only in `us-east-1`, so a regional alarm cannot use them. A-01 detects a failure of the CloudFront path, because the canary calls the API through CloudFront. The SLO dashboard and the monthly SLO report (REQ-AVAIL-001) use all three parts.

The burn rate in A-14 is the speed of the error budget use. A burn rate of 14.4 uses 2 % of the 30-day budget (43 min) in 1 h. Two windows (a long and a short one) reduce false alarms. A-02 (P1) reacts in 5 min to a large failure: 5 % errors is a burn rate of 50. A-14 reacts to a smaller failure that lasts longer. The composite alarm "API outage" groups A-01, A-02 and A-14, so one incident gives one page.

## 6. Alert routing and severity

| Severity | Meaning | Response time | Channel | Example |
|---|---|---|---|---|
| P1 critical | Users cannot use a core flow, or data is at risk | Acknowledge in 5 min, work starts at once, 24 hours a day | SNS topic `alerts-p1`. An on-call paging service (for example PagerDuty, through an SNS HTTPS subscription) pages the on-call engineer. If nobody acknowledges in 15 min, the paging service escalates to the second engineer. AWS Chatbot also posts the alarm in the team chat. | A-01, A-02, A-10 |
| P2 high | Quality is lower, or a failure can become P1 soon | Acknowledge in 30 min during working hours | SNS topic `alerts-p2`. AWS Chatbot posts the alarm in the team chat with a mention of the on-call engineer. | A-03, A-04, A-06 |
| P3 warning | A trend or a small deviation | Next working day | SNS topic `alerts-p3`. The team tracker opens a ticket (SNS HTTPS subscription), and AWS Chatbot posts the alarm in the team chat. The team reviews the tickets each week. | A-02 (0.1 %), A-15 (reconciliation) |

Rules:

1. Each alert has a dashboard link, a runbook link ([section 7](#7-mitigation-plan-for-the-most-critical-alerts)) or a first action in [section 5.2](#52-alert-rules), and the `traceId` of an example failure when one exists.
1. A composite alarm groups related alarms, so one cause gives one page. For example, "API outage" groups A-01, A-02 and A-14, and "Kafka down" groups A-04, A-05 and A-10.
1. Each P1 incident has a short post-incident review. The review lists the cause, the time to detect, the time to recover and the action items.
1. The team reviews all alert thresholds every 3 months and after each incident. The team removes or changes an alert that nobody acts on.
1. A deployment to `staging` and `prod` shows a marker on the dashboards, so the team can link a change in the metrics to a release.

## 7. Mitigation plan for the most critical alerts

The plan covers 4 alert groups. Each group stops a core flow or puts data at risk: the API outage (A-01, A-02, A-14), the event pipeline (A-04, A-06, A-10), the database (A-07) and stuck trades (A-09). Each runbook has the same structure: a table with the alerts, the impact and the exit criteria, then the first checks and the actions as numbered lists. The related design measures are in the [resiliency model](06-resiliency-model.md).

### 7.1 R-1: API is down or returns errors

| Item | Description |
|---|---|
| Alerts | A-01, A-02 (P1), A-14 |
| Impact | Employees cannot see or claim shifts. Managers cannot publish. The 99.9 % target (43 min per month) is at risk. |
| Exit criteria | The error ratio is below 0.1 % for 15 min. The synthetic probe passes. The burn rate is below 1. |
| After | Post-incident review. Report the minutes of downtime against the error budget. |

**First checks (5 min)**

1. Open the "Service health" dashboard. Find the service and the route that fail.
1. Find out if the failure is on one route or on all routes.
1. Look for a deployment in the last hour (the release marker).
1. Check the ALB healthy host count and the 5xx that the ALB generates (`HTTPCode_ELB_5XX_Count`).
1. Check the WAF blocked requests and the status of the AWS services.

**Actions**

1. **A bad release:** run `helm rollback` for the service.
1. **One pod or node:** delete the pod. Cordon the node.
1. **A dependency fails:** check the circuit breaker state (O-15), the database (R-3) and Kafka (R-2). The API answers 503 with `Retry-After`, which is the designed behavior.
1. **A traffic flood:** check O-04 and O-18. Tighten the WAF rate rule or enable the stricter rule group.
1. **Overload:** raise `minReplicas` of the HPA with `kubectl patch hpa`. If necessary, also raise `maxReplicas`. Do not use `kubectl scale`, because the HPA overwrites the replica count. Then change the Helm values, so that the next release keeps the change. Check the node limit of 9 ([deployment model](08-deployment-model.md), section 9.1).

### 7.2 R-2: events do not flow (outbox, Kafka and dead-letter topics)

| Item | Description |
|---|---|
| Alerts | A-04, A-05, A-06, A-10 |
| Impact | Notifications, replicas and analytics are late or stale. API writes still succeed, because the outbox keeps the events. A long delay lowers the quality of the product (REQ-PERF-002) and the freshness of the membership cache. |
| Exit criteria | Outbox lag below 5 s (O-09). Consumer lag at the normal level (O-10). No new DLQ message for 15 min (O-11). Every DLQ message since the start of the incident is replayed or marked resolved in the replay log. |
| Data safety | No event is lost. The outbox holds the events up to the storage limit. Kafka keeps the events for 7 days and the DLQ messages for 14 days. Consumers are idempotent, so a replay is safe. |

**First checks**

1. Look at the outbox lag (O-09). If it grows, the relay or Kafka is the cause.
1. Check MSK: under-replicated partitions, active controller and disk (O-13).
1. Check the consumer lag per group (O-10). Find out if one group or all groups have lag.
1. Check the new DLQ messages (O-11) and the error of the first message.

**Actions**

1. **Relay stopped:** find the holder of the relay Lease (for example `scheduling-outbox-relay-leader`). Read the logs of the service. Restart the pod.
1. **Poison row:** if one row fails 5 times (A-04), read the error in the logs. Fix the row or the topic. The relay then continues in the order of `id`.
1. **Broker problem:** let MSK recover. Check the broker disk. Increase the storage when the disk use is above 85 %.
1. **Consumer lag:** check the HPA of the consumer. A consumer group can use at most 12 replicas (12 partitions).
1. **DLQ messages:** fix the cause first. Then follow the replay procedure ([resiliency model](06-resiliency-model.md), section 7.1):
   - A DLQ message with the recipient and channel headers is a failed delivery (CS-5). The replay sets the matching `deliveries` row back to `PENDING`. It does not do this for a push subscription that answered 404 or 410.
   - A DLQ message without these headers is a handler failure. The replay publishes it again to the source topic with the same `eventId`.
   - Write each replayed or resolved message in the replay log.
1. **Urgent case, stale membership:** delete the `principal:{sub}` key in Redis for the affected member.

### 7.3 R-3: database problem

| Item | Description |
|---|---|
| Alerts | A-07, A-03 |
| Impact | One service has slow or failed writes. A failure of `scheduling_db` stops claims, assignments and publications. |
| Exit criteria | Latency back to the targets. No lock timeouts (SQLSTATE `55P03`) for 15 min. The invariant queries of REQ-REL-001 return 0 rows. |

**First checks**

1. Find the instance.
1. Read the RDS events. Look for a failover.
1. Check the CPU, the connections, the free storage and the pool wait time (O-07).
1. Check the lock waits and the deadlocks (O-08), and the top SQL in Performance Insights.

**Actions**

1. **A Multi-AZ failover is in progress:** wait 60 to 120 s. The pool reconnects. The clients retry with the same key.
1. **Storage below 20 %:** raise the storage (gp3 autoscaling). Find the table that grows (the outbox or `notifications`). Run the cleanup job.
1. **High CPU or slow query:** find the query. Add an index or stop the cause. If the load is real, raise the instance class (a failover of about 60 s).
1. **Connection limit:** check the pool size and the number of pods. Stop the leak.
1. **Corruption or an operator error:** do a point-in-time restore ([resiliency model](06-resiliency-model.md), section 7.2).

### 7.4 R-4: trade requests stuck in `EXECUTING`

| Item | Description |
|---|---|
| Alerts | A-09, A-06 |
| Impact | Two employees wait for a trade, and their assignments are locked. A trade lock stops to count at `trade_lock_expires_at`, the expiry time of the request ([concurrency patterns](04-concurrency.md), CS-3). Thus the lock cannot block longer than the trade TTL. |
| Exit criteria | No request in `EXECUTING` for more than 5 min. Both assignments have no trade lock. |

**First checks**

1. Find `ExecuteTrade` of the request. Find out if it is still pending in `trade.commands.v1` (lag of the `scheduling-service` group, O-10) or in the DLQ.
1. Check that the Scheduling service is available (O-02, O-06).
1. Look for a `TradeExecutionFailed` event of the request.

**Actions**

1. Find the cause and repair it. Then replay `ExecuteTrade` from the DLQ. The pivot is idempotent.
1. If the Scheduling service is down, follow R-1.
1. If you cannot repair the request, and `ExecuteTrade` is in the DLQ or no longer pending, run the trade abort procedure ([resiliency model](06-resiliency-model.md), section 7.3). In one transaction, the Trade service sets `EXECUTING` → `FAILED` with the reason `OPERATOR_ABORT`, writes `trade_request_transitions`, and writes `TradeFailed` and `ReleaseTradeLocks` to the outbox. This is the existing `EXECUTING` → `FAILED` compensation of CS-3. A later `ExecuteTrade` for the request fails, because the locks are released.
1. Do not wait for the trade expiry job. The job never changes a request in `EXECUTING`.
1. Check that both employees got the notification of `TradeFailed`.

## 8. Related documents

| Document | Content |
|---|---|
| [SRS](01-srs.md) | REQ-PERF-001, REQ-PERF-002, REQ-AVAIL-001, REQ-REL-001, REQ-OBS-001 |
| [Architecture](02-architecture.md) | Observability design, jobs, outbox, rate limit policies |
| [Concurrency patterns](04-concurrency.md) | Lock timeout (CS-1), trade locks and their compensation (CS-3), Leases and fencing of the jobs (CS-6) |
| [API contract](api/openapi.yaml) | API-08 and API-12, which the synthetic probe calls |
| [Resiliency model](06-resiliency-model.md) | Failure modes that these alerts detect, recovery procedures (dead-letter replay, trade abort) |
| [Deployment model](08-deployment-model.md) | Resources that the metrics describe, SNS topics, ADOT agents and gateway, CloudWatch |
| [Analytics model](09-analytics-model.md) | Functional (business) metrics, use of the claim outcomes (M-06, M-07), reconciliation check |
