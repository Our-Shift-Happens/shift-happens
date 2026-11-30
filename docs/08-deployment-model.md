# Shift Happens deployment model

| Item | Value |
|---|---|
| Deliverable | 10. Deployment model |
| Version | 1.1 |
| Date | 2026-11-30 |
| Authors | Shift Happens team, Faculty of Applied Mathematics and Informatics, Ivan Franko National University of Lviv |
| Related documents | [Architecture](02-architecture.md), section 10 · [Resiliency model](06-resiliency-model.md) · [Security model](07-security-model.md) · [Analytics model](09-analytics-model.md) · [Monitoring and alerting model](10-monitoring-alerting-model.md) |

**Revision history**

| Version | Date | Author | Change |
|---|---|---|---|
| 1.0 | 2026-11-14 | Shift Happens team | First release for deliverable 10. |
| 1.1 | 2026-11-30 | Shift Happens team | Review fixes: RDS cross-Region automated backups to `eu-west-1` and the needs of a region rebuild (no RTO in v1); regional AWS WAF on the Cognito user pool; secret origin header for the ALB; VPC endpoints with X-Ray and EKS Auth; NetworkPolicy egress allow-list and internet egress for 3 workloads; PodDisruptionBudget, zone spread and `preStop` for every service; `adot-gateway` with tail sampling; complete add-on list; Amazon QuickSight; alert routing by severity; a `dev` environment that can be built; pipeline gates, SPA deployment and migration Job; IAM rights of the Analytics service; cost at `eu-central-1` prices. |

## Contents

1. [Summary](#1-summary)
1. [Infrastructure diagram](#2-infrastructure-diagram)
1. [Resource types and their roles](#3-resource-types-and-their-roles)
1. [Network design](#4-network-design)
1. [Kubernetes workloads](#5-kubernetes-workloads)
1. [Identity, access and encryption](#6-identity-access-and-encryption)
1. [Environments](#7-environments)
1. [Delivery pipeline](#8-delivery-pipeline)
1. [Scaling, backup and cost](#9-scaling-backup-and-cost)
1. [Related documents](#10-related-documents)

## 1. Summary

Shift Happens runs in one AWS Region (`eu-central-1`, Frankfurt) with 3 Availability Zones. The edge is Amazon CloudFront with AWS WAF. The application runs as containers on Amazon EKS. All state is in managed services: Amazon RDS for PostgreSQL, Amazon MSK, Amazon ElastiCache, and Amazon S3. A second EU Region (`eu-west-1`, Ireland) keeps copies of the backups, the images and the keys. It has no running stack in v1. The team describes the whole infrastructure as code (Terraform), and a GitHub Actions pipeline deploys it.

| Item | Value |
|---|---|
| Region | `eu-central-1` (data of the target market stays in the EU) |
| Disaster recovery Region | `eu-west-1` (EU): backup copies only, manual rebuild ([section 9.2](#92-backup-and-recovery)) |
| Availability Zones | 3 (`eu-central-1a`, `eu-central-1b`, `eu-central-1c`) |
| Accounts | 3 AWS accounts: `dev`, `staging`, `prod` |
| Compute | Amazon EKS, managed node groups |
| Infrastructure as code | Terraform with a remote state in Amazon S3 and a lock in Amazon DynamoDB |
| Deployment | GitHub Actions, Helm charts, rolling updates |

## 2. Infrastructure diagram

The diagram shows the production environment. Boxes with the same name in three zones show the Multi-AZ layout. Arrows show the main traffic path, the connections to the data layer, the alarm path and the backup copies. Dotted arrows show calls to AWS APIs and to the internet.

```mermaid
flowchart TB
  users(["Users<br/>browsers"])
  dns["Amazon Route 53<br/>app. and api. records"]

  subgraph edge["AWS edge (global)"]
    waf["AWS WAF<br/>global web ACL"]
    cf["Amazon CloudFront<br/>2 distributions"]
  end

  s3[("Amazon S3<br/>SPA files")]

  subgraph region["AWS Region eu-central-1"]
    subgraph vpc["VPC 10.0.0.0/16"]
      subgraph pub["Public subnets (3 zones)"]
        alb["Application Load Balancer<br/>(spans 3 zones)"]
        nat["NAT gateways<br/>(one per zone)"]
      end
      subgraph app["Private application subnets (3 zones)"]
        subgraph eks["Amazon EKS cluster"]
          ng1["Node group zone a<br/>m6i.large"]
          ng2["Node group zone b<br/>m6i.large"]
          ng3["Node group zone c<br/>m6i.large"]
          pods["Pods: Edge Gateway,<br/>Organization, Scheduling,<br/>Trade, Notification, Analytics"]
          agents["ADOT agents, adot-gateway,<br/>Fluent Bit"]
        end
      end
      subgraph data["Private data subnets (3 zones)"]
        rds[("Amazon RDS for PostgreSQL<br/>5 instances, Multi-AZ<br/>primary + standby")]
        msk[["Amazon MSK<br/>3 brokers, one per zone"]]
        ec[("Amazon ElastiCache for Redis<br/>2 shards, 1 replica each")]
        vpce["VPC endpoints: S3 gateway,<br/>ECR, Secrets Manager, Logs,<br/>Monitoring, X-Ray, STS, EKS Auth"]
        qseni["QuickSight VPC connection<br/>(network interfaces)"]
      end
    end
    subgraph managed["AWS managed services (outside the VPC)"]
      wafr["AWS WAF<br/>regional web ACL"]
      cognito["Amazon Cognito<br/>user pool"]
      ses["Amazon SES"]
      ecr["Amazon ECR"]
      sm["AWS Secrets Manager<br/>+ AWS KMS"]
      obs["Amazon CloudWatch<br/>+ AWS X-Ray"]
      sns["Amazon SNS + AWS Chatbot<br/>alerts-p1, -p2, -p3"]
      qs["Amazon QuickSight<br/>Enterprise"]
    end
  end

  subgraph dr["DR Region eu-west-1 (copies only)"]
    drcopy[("RDS backup replicas,<br/>ECR and secret replicas,<br/>Terraform state copy")]
  end

  push["Web Push services<br/>(browser vendors)"]
  oncall["Paging service,<br/>team chat, ticket tracker"]
  syn["CloudWatch Synthetics<br/>canary in eu-central-1"]

  users --> dns
  users --> waf --> cf
  cf -->|"static files"| s3
  cf -->|"HTTPS and WSS<br/>+ origin header"| alb
  alb --> pods
  ng1 --- pods
  ng2 --- pods
  ng3 --- pods
  pods --> rds
  pods --> msk
  pods --> ec
  pods -.->|"443, 3 workloads"| nat
  nat -.-> ses
  nat -.-> push
  nat -.-> cognito
  pods -.-> vpce
  agents -.-> vpce
  vpce -.-> ecr
  vpce -.-> sm
  vpce -.-> obs
  obs --> sns
  sns --> oncall
  qs -.-> qseni
  qseni -->|"5432, analytics_db only"| rds
  users -->|"OAuth 2.0 + PKCE"| wafr
  wafr --> cognito
  syn -->|"probe every 60 s"| cf
  rds -.->|"cross-Region<br/>backup replication"| drcopy
```

## 3. Resource types and their roles

| Layer | Resource type | Role in Shift Happens | Configuration (production, initial) | Why this type |
|---|---|---|---|---|
| DNS | Amazon Route 53 | Hosted zone `shifthappens.example`, alias records for `app.` and `api.` | Public hosted zone, health checks off in v1 | Managed DNS with alias records to CloudFront |
| Edge | Amazon CloudFront | Two distributions. `app.` serves the SPA from S3. `api.` passes API and WebSocket traffic to the ALB without caching. | TLS 1.2 or later, HTTP/2 and HTTP/3, origin access control for S3. The `api.` origin adds the custom header `X-Origin-Verify` with a secret from AWS Secrets Manager, rotated every 90 days. | Global edge, TLS termination, one place for HSTS and CSP headers |
| Edge | AWS WAF (global) | Managed rule groups (core rule set, known bad inputs, IP reputation) and a rate rule of 2000 requests per 5 min per IP | One global web ACL on both distributions, `count` mode for 7 days, then `block` | Blocks common attacks and floods before they reach the cluster |
| Edge | AWS WAF (regional) | Protects the Cognito managed login and token endpoints. Sign-in traffic goes directly to Cognito and does not pass CloudFront. | Regional web ACL in `eu-central-1`, associated with the Cognito user pool. Rate rule of 100 requests per 5 min per IP on the sign-in and token paths (`/login`, `/oauth2/token`). IP reputation list. `count` mode for 7 days, then `block`. | Sign-in rate limit for T-03 ([security model](07-security-model.md), section 8) |
| Static files | Amazon S3 | Private bucket for the SPA build | Versioning on, block public access, access only for CloudFront | Cheap and durable hosting of static files |
| Certificates | AWS Certificate Manager | TLS certificates for CloudFront (in `us-east-1`) and the ALB | DNS validation, automatic renewal | Free, managed certificates |
| Load balancing | Application Load Balancer | Routes HTTPS and WebSocket traffic to the Edge Gateway pods with IP targets | Public subnets. The security group allows only the CloudFront origin-facing managed prefix list. The listener forwards only requests with the correct `X-Origin-Verify` header. The default action returns 403. Idle timeout 3600 s for WebSocket. Target group deregistration delay 30 s. | Layer 7 routing with health checks and WebSocket support |
| Network | Amazon VPC | One network for the cluster and the data layer | `10.0.0.0/16`, 3 zones, [subnet plan](#4-network-design) | Isolation of the data from the internet |
| Network | NAT gateway (one per zone) | Outbound HTTPS for three workloads: Edge Gateway (Cognito JWKS), Organization service (Cognito admin API, SES), Notification service (SES, Web Push services) | One per zone, so a zone failure does not cut the other zones | Pods have no public IP addresses |
| Network | VPC endpoints | Private access to AWS APIs without the NAT gateway | Gateway endpoint for S3. Interface endpoints in the 3 private data subnets, with private DNS: `ecr.api`, `ecr.dkr`, `secretsmanager`, `logs`, `monitoring`, `xray`, `sts`, `eks-auth` (EKS Pod Identity). | Lower NAT cost and traffic that stays in the AWS network |
| Compute | Amazon EKS | Container platform for 6 services | A Kubernetes version in EKS standard support (1.35 or later on 2026-11-30), managed node groups, one per zone. The VPC CNI enforces the NetworkPolicy objects. | Managed control plane, rolling updates, autoscaling |
| Compute | EC2 `m6i.large` nodes | Worker nodes | 3 to 9 nodes, spread across 3 zones, Cluster Autoscaler. Encrypted 50 GiB gp3 root volume. Launch template: IMDSv2 required (`http_tokens = required`) and `http_put_response_hop_limit = 1`, so pods cannot read the credentials of the node role ([security model](07-security-model.md), T-21). | 2 vCPU and 8 GiB memory per node is enough for the first load (200 requests/s) |
| Container registry | Amazon ECR | Images of the 6 services | Scan on push, immutable tags, lifecycle rule for old images, cross-Region replication to `eu-west-1` | Image scan and IAM access control |
| Database | Amazon RDS for PostgreSQL 16 | One instance per service database (5) | `db.t4g.medium` (`db.m6g.large` for `scheduling_db`), Multi-AZ, 100 GiB gp3 storage, encrypted with KMS, automated backups 7 days, cross-Region automated backups replication to `eu-west-1` (7 days), extension `btree_gist`, Enhanced Monitoring (60 s), Performance Insights (7 days) | Row locks, exclusion constraints and row-level security. Managed backups and failover. |
| Messaging | Amazon MSK | Kafka for events and commands | 3 brokers `kafka.m5.large`, one per zone, 100 GiB storage each, TLS and IAM access control, replication factor 3, `min.insync.replicas=2`, enhanced monitoring `PER_BROKER` | Managed Kafka with 3-zone replication |
| Cache | Amazon ElastiCache for Redis | Rate limits, idempotency reservations, membership cache, WebSocket presence | `cache.t4g.small`, cluster mode with 2 shards, 1 replica per shard in another zone, TLS. One shared AUTH token for all services in v1. Planned: ElastiCache RBAC with one user per service and key-pattern ACLs ([section 6](#6-identity-access-and-encryption)). | Low-latency state that the system can lose |
| Identity | Amazon Cognito user pool | Sign-in, TOTP MFA, tokens | Public app client with PKCE, refresh token rotation, Plus feature plan with threat protection (advanced security features), regional web ACL of AWS WAF | Managed identity provider (no password storage in the product) |
| Email | Amazon SES | Invitation and notification emails | Verified domain with DKIM, SPF and DMARC. Production access (outside the sandbox). Configuration set for bounces and complaints. | Low-cost, reliable email |
| Secrets | AWS Secrets Manager | Database credentials, `X-Principal` signing key, VAPID key, Redis AUTH token, CloudFront origin header secret | Rotation of the database credentials every 30 days with the alternating-users strategy. Rotation of the origin header secret every 90 days. Replicas of the `X-Principal` signing key and the VAPID key in `eu-west-1`. Access by Pod Identity. | No secret in images or Git |
| Keys | AWS KMS | Encryption keys for RDS, MSK, ElastiCache, S3, Secrets Manager and CloudWatch Logs | One customer-managed key per data type, key rotation on. Keys in `eu-west-1` for the backup replicas and the replica secrets. | Control and audit of key use |
| Observability | Amazon CloudWatch | Logs, metrics, alarms, dashboards, Container Insights, Synthetics canary, Logs Insights queries | Log retention 30 days, alarms to Amazon SNS. A Synthetics canary in `eu-central-1` calls API-12 and API-08 through `api.shifthappens.example` every 60 s, with a synthetic test organization ([monitoring model](10-monitoring-alerting-model.md), O-16). | One place for logs and metrics |
| Observability | AWS X-Ray with the ADOT collector | Distributed traces | The SDK records all spans. The ADOT agents send the spans, routed by trace ID, to `adot-gateway`. It keeps every trace with a problem response (4xx or 5xx) or an ERROR span, and 5 % of the other traces (tail sampling). It exports to X-Ray through the `xray` endpoint ([section 5](#5-kubernetes-workloads)). | Trace search by `traceId` (REQ-OBS-001) |
| Alerting | Amazon SNS, AWS Chatbot and an on-call paging service | Route the alarms by severity | Three topics. `alerts-p1`: the paging service (for example PagerDuty, through an SNS HTTPS subscription) with escalation to the second engineer after 15 min, and the team chat (AWS Chatbot). `alerts-p2`: the team chat with a mention of the on-call engineer. `alerts-p3`: a ticket in the team tracker (SNS HTTPS subscription) and the team chat. | Paging, escalation and tickets as in the [monitoring model](10-monitoring-alerting-model.md), section 6 |
| Analytics | Amazon QuickSight (Enterprise edition) | Product-team dashboards of the [analytics model](09-analytics-model.md). They read only `analytics_db`. | VPC connection with network interfaces in the private data subnets and security group `sg-quicksight`. Read-only database user `analytics_reporting` with TLS, credentials in Secrets Manager. 2 to 3 authors and 5 to 10 readers. Sign-in through IAM Identity Center with MFA. | Managed BI without servers, private connection to RDS |
| IaC state | Amazon S3 and Amazon DynamoDB | Terraform state and lock | Versioning, encryption, access only for the pipeline. S3 cross-Region replication of the state bucket to `eu-west-1`. | Safe team use of Terraform |

## 4. Network design

### 4.1 Subnets

| Subnet group | Zones | CIDR (per zone) | Contents | Route to the internet |
|---|---|---|---|---|
| Public | a, b, c | `10.0.0.0/24`, `10.0.1.0/24`, `10.0.2.0/24` | ALB, NAT gateways | Internet gateway |
| Private application | a, b, c | `10.0.16.0/20`, `10.0.32.0/20`, `10.0.48.0/20` | EKS nodes and pods | Through the NAT gateway of the zone |
| Private data | a, b, c | `10.0.64.0/24`, `10.0.65.0/24`, `10.0.66.0/24` | RDS, MSK, ElastiCache, interface VPC endpoints, QuickSight network interfaces | None |

The data subnets have no route to the internet. The nodes and the pods use the VPC endpoints for AWS services. Only three workloads use the NAT gateway ([section 4.3](#43-kubernetes-network-rules)).

### 4.2 Security groups

| Security group | Inbound | Outbound |
|---|---|---|
| `sg-alb` | 443 from the CloudFront origin-facing managed prefix list (`com.amazonaws.global.cloudfront.origin-facing`) only. The listener rule also requires the secret header `X-Origin-Verify`, because the prefix list contains the addresses of all CloudFront distributions. | To `sg-nodes` on the gateway port |
| `sg-nodes` | From `sg-alb` (gateway port), and from other nodes (pod to pod, restricted by Kubernetes NetworkPolicy) | To the data security groups and `sg-vpce`. 443 to the internet through the NAT gateway (only 3 workloads, restricted by NetworkPolicy). |
| `sg-rds` | 5432 from `sg-nodes`. On the `analytics_db` instance only: 5432 from `sg-quicksight`. This rule is in a second group, `sg-rds-analytics`, that only the `analytics_db` instance has. | None needed |
| `sg-msk` | 9098 (TLS and IAM) from `sg-nodes` | None needed |
| `sg-redis` | 6379 from `sg-nodes` | None needed |
| `sg-vpce` | 443 from `sg-nodes` | None needed |
| `sg-quicksight` | All TCP from `sg-rds-analytics` (return traffic, because the QuickSight network interface is not stateful) | 5432 to the `analytics_db` instance (`sg-rds-analytics`) |

The EKS cluster security group stays on the nodes together with `sg-nodes`. It carries the control plane traffic: from the API server to the kubelet (10250) and to the webhooks of the add-ons, and from the nodes to the API server (443).

### 4.3 Kubernetes network rules

The services run in the namespace `shift-happens`. The ADOT collectors and Fluent Bit run in the namespace `observability`. The cluster add-ons run in `kube-system`. The VPC CNI enforces the NetworkPolicy objects (network policy support on, [section 5](#5-kubernetes-workloads)).

- Each of the namespaces `shift-happens` and `observability` has a default-deny NetworkPolicy for ingress and egress.
- Egress allow-list for every pod in `shift-happens`:
  - DNS to `kube-dns` in `kube-system` (53 UDP and TCP).
  - OTLP to the ADOT agents in `observability` (4317 and 4318).
  - The private data subnets on 5432 (RDS), 9098 (MSK) and 6379 (ElastiCache). The database user and the MSK IAM role of each service limit it to its own data.
  - The VPC endpoints in the private data subnets on 443.
  - The service ports in the ingress rules below.
- Ingress to the `edge-gateway` pods is allowed from the public subnets (the ALB, IP targets) on the gateway port.
- Ingress to the `scheduling-service` pods is allowed from the `edge-gateway` and `trade-service` pods, on the HTTP port only. Ingress to the other service pods is allowed from the `edge-gateway` pods only.
- A NetworkPolicy cannot filter by HTTP path. Two controls keep `/internal/**` internal in v1: the gateway never routes `/internal/**` ([architecture](02-architecture.md), section 5.1), and each service checks the signed `X-Principal`. On an internal call, the Trade service forwards the `X-Principal` of the user, and the `/internal/**` endpoints of the Scheduling service accept the audience `trade-service`. The planned mesh adds a per-path authorization policy ([security model](07-security-model.md), section 9.2).
- Only three workloads have egress to the internet (through the NAT gateway), and only on port 443:
  - `edge-gateway`: Cognito JWKS.
  - `organization-service`: Cognito admin API, SES (invitation emails).
  - `notification-service`: SES, Web Push services.
- The internet egress rule of these workloads allows `0.0.0.0/0` on 443 except the private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`) and the link-local range `169.254.0.0/16` (with the instance metadata address). Their own data stores and the VPC endpoints stay reachable through the allow-list above. This control also limits SSRF through a push endpoint ([security model](07-security-model.md), T-21).
- The `analytics-service` has no internet egress. It reads CloudWatch through the `monitoring` and `logs` endpoints.
- In `observability`, the ADOT agents accept OTLP (4317 and 4318) from the pods in `shift-happens`, and `adot-gateway` accepts OTLP (4317) from the agents. The `adot-collector`, `adot-gateway` and `fluent-bit` pods can connect to DNS and to the VPC endpoints on 443.
- A mesh with mTLS is planned for the first release after the production launch ([security model](07-security-model.md#92-service-mesh-and-mtls), section 9.2).

## 5. Kubernetes workloads

| Workload | Replicas (min to max) | CPU request and limit | Memory request and limit | Autoscaling signal | Notes |
|---|---|---|---|---|---|
| `edge-gateway` | 2 to 10 | 250 m, 1 | 256 MiB, 512 MiB | CPU 60 % | ALB target (IP mode) with the pod readiness gate. Internet egress on 443 (Cognito JWKS). |
| `organization-service` | 2 to 4 | 250 m, 500 m | 256 MiB, 512 MiB | CPU 60 % | Runs the outbox relay (Lease). Internet egress on 443 (Cognito admin API, SES). |
| `scheduling-service` | 2 to 8 | 500 m, 1 | 384 MiB, 768 MiB | CPU 60 % | Runs the outbox relay (Lease `scheduling-outbox-relay-leader`) |
| `trade-service` | 2 to 4 | 250 m, 500 m | 256 MiB, 512 MiB | CPU 60 % | Runs the outbox relay (Lease) and the `trade-expiry` job (Lease `trade-expiry-leader`) |
| `notification-service` | 2 to 12 | 250 m, 1 | 256 MiB, 512 MiB | CPU 60 % and Kafka consumer lag (KEDA) | At most 12 replicas, because of 12 partitions. Runs the `shift-reminders` job (Lease `reminder-leader`). Internet egress on 443 (SES, Web Push). |
| `analytics-service` | 2 to 4 | 250 m, 500 m | 384 MiB, 768 MiB | CPU 60 % | Runs the `analytics-rollup` job (Lease `analytics-rollup-leader`) and the daily copy of the CloudWatch counters (`GetMetricData`, Logs Insights) |
| `adot-collector` | DaemonSet | 100 m, 200 m | 128 MiB, 256 MiB | — | Agent. Receives OTLP from the pods of its node (Service with `internalTrafficPolicy: Local`). Sends metrics to CloudWatch (EMF). Sends spans to `adot-gateway` with the `loadbalancing` exporter, routed by trace ID. |
| `adot-gateway` | 2 (Deployment) | 250 m, 500 m | 512 MiB, 1 GiB | — | Runs the `tail_sampling` processor: keeps every trace with a 4xx or 5xx response or an ERROR span, and 5 % of the other traces. Exports to X-Ray through the `xray` endpoint. |
| `fluent-bit` | DaemonSet | 100 m, 200 m | 128 MiB, 256 MiB | — | Logs to CloudWatch Logs through the `logs` endpoint |
| `vpc-cni` (`enableNetworkPolicy: true`), `kube-proxy`, `eks-pod-identity-agent` | DaemonSet (EKS add-ons) | EKS defaults | EKS defaults | — | Pod network, NetworkPolicy enforcement, Pod Identity credentials |
| Secrets Store CSI driver and AWS provider | DaemonSet | 50 m, 200 m | 64 MiB, 256 MiB | — | Mounts the secrets as files. Rotation reconciler on ([section 6](#6-identity-access-and-encryption)). |
| `amazon-cloudwatch-observability` (Container Insights agent) | DaemonSet | 100 m, 500 m | 128 MiB, 256 MiB | — | Pod and node metrics for O-05 and O-06 |
| `coredns` | 2 | 100 m, — | 70 MiB, 170 MiB | — | Cluster DNS |
| `metrics-server` | 2 | 100 m, 500 m | 128 MiB, 256 MiB | — | CPU metrics for the HPAs |
| KEDA (operator and metrics server) | 2 each | 100 m, 500 m | 128 MiB, 256 MiB | — | Scales `notification-service` on CPU and on the MSK consumer lag (CloudWatch `SumOffsetLag` of its consumer group) |
| AWS Load Balancer Controller | 2 | 100 m, 500 m | 128 MiB, 256 MiB | — | ALB, target groups, pod readiness gate |
| Cluster Autoscaler | 1 (leader election) | 100 m, 500 m | 128 MiB, 256 MiB | — | Adds and removes nodes |

Rules for the Deployments of the 6 services and of `adot-gateway`:

- In `staging` and `prod`, each Deployment has a PodDisruptionBudget with `minAvailable: 1`. A node drain (Cluster Autoscaler scale-down or a node group upgrade) cannot evict all replicas at the same time.
- Each Deployment has `topologySpreadConstraints` on `topology.kubernetes.io/zone` (`maxSkew: 1`, `whenUnsatisfiable: DoNotSchedule`) and on `kubernetes.io/hostname` (`maxSkew: 1`, `whenUnsatisfiable: ScheduleAnyway`). Thus the 2 or more replicas run in different zones ([architecture](02-architecture.md), section 10).
- Each Deployment has a readiness probe, a liveness probe and a rolling update with `maxUnavailable: 0`.
- Each pod has a `preStop` hook that waits 15 s. During this time, the pod still accepts requests, and the ALB and the Service endpoints remove the pod. Then the pod stops accepting new connections, finishes the active requests and ends. A request takes at most 12 s in the Edge Gateway and 10 s in the other services ([resiliency model](06-resiliency-model.md), section 5.1). `terminationGracePeriodSeconds` is 45 s.
- The namespace `shift-happens` has the label `elbv2.k8s.aws/pod-readiness-gate-inject: enabled`. The AWS Load Balancer Controller adds the readiness gate to the `edge-gateway` pods, because they are ALB targets. Thus a new gateway pod is Ready only when its ALB target is healthy. The ALB target group has a deregistration delay of 30 s.
- A WebSocket client reconnects to another pod.

The ALB health check uses the readiness probe path of the gateway pod. This check covers only the gateway itself, so a failed upstream service does not remove all gateway targets. The Synthetics canary checks the full path through CloudFront, the ALB, the gateway and the services ([monitoring model](10-monitoring-alerting-model.md), O-16).

## 6. Identity, access and encryption

| Area | Design |
|---|---|
| Pod access to AWS | EKS Pod Identity. One IAM role per service account with least privilege. Only the Organization service can call the Cognito admin APIs. The Organization service (invitation emails) and the Notification service (email notifications) can call SES `SendEmail`. The Analytics service can call `cloudwatch:GetMetricData` for the daily copy of the counter totals ([analytics model](09-analytics-model.md)). It can also call `logs:StartQuery` and `logs:GetQueryResults` on the log group of the Edge Gateway only, for the daily Logs Insights query of the member activity. MSK IAM rights per service as in the [architecture](02-architecture.md), section 8.3. |
| Node access | The node role has only the managed node policies. The nodes require IMDSv2 with a hop limit of 1, so a pod cannot use the node role. |
| Human access | AWS IAM Identity Center with MFA. Read-only role by default. A separate role with a time limit for changes in production. The product team signs in to Amazon QuickSight through IAM Identity Center with MFA. No IAM users and no long-lived access keys. |
| Pipeline access | GitHub OIDC to an IAM role per environment. No stored AWS keys in GitHub. |
| Encryption in transit | TLS 1.2 or later from the browser to CloudFront, and from CloudFront to the ALB. TLS to RDS, MSK and ElastiCache, also from QuickSight to `analytics_db`. HTTP inside the cluster in v1 (mTLS planned). |
| Encryption at rest | KMS keys for RDS, MSK, ElastiCache, S3, Secrets Manager, EBS volumes and CloudWatch Logs. The backup replicas and the replica secrets in `eu-west-1` use KMS keys in `eu-west-1`. |
| Secrets | AWS Secrets Manager, mounted through the Secrets Store CSI driver ([architecture](02-architecture.md), section 8.4). The driver runs with `enableSecretRotation=true` and a poll interval of 2 min. The database credentials rotate every 30 days with the alternating-users strategy, so the previous database user stays valid for one more period. A service reads the credentials file again when the database rejects a new connection with an authentication error. |
| Redis access | One shared AUTH token for all services in v1, over TLS. Planned: ElastiCache RBAC with one Redis user per service and key-pattern ACLs, so that only `edge-gateway` can write `principal:*` and `rl:*` ([security model](07-security-model.md), T-11). |
| Audit of AWS | AWS CloudTrail in all accounts, delivered to a separate log archive bucket with Object Lock |
| Threat detection | Amazon GuardDuty and AWS Security Hub on all accounts |

## 7. Environments

| Environment | Purpose | AWS account | Size | Data |
|---|---|---|---|---|
| Local | Development and unit tests | None | Docker Compose with PostgreSQL, Redpanda (Kafka), Redis and a Cognito mock | Fixtures |
| `dev` | Integration of the main branch, manual tests | `dev` | Subnets in 2 zones, because EKS, the ALB and the RDS subnet group need 2. Nodes in 1 zone. 1 NAT gateway. 1 replica per service and no PodDisruptionBudget (with 1 replica, it blocks node drains). 5 `db.t4g.micro` single-AZ instances. ElastiCache: 1 shard without a replica. Kafka: Redpanda on EKS (1 broker), topics with replication factor 1 and `min.insync.replicas=1`, SASL/SCRAM over TLS instead of MSK IAM. | Fixtures |
| `staging` | Release tests, load tests (REQ-PERF-001) and failure tests ([resiliency model](06-resiliency-model.md)) | `staging` | Same as production. The team scales it down outside the test windows. | Synthetic organization with 200 employees. No production data. |
| `prod` | Real users | `prod` | As in [section 3](#3-resource-types-and-their-roles) | Real data |

The same container image and the same Helm chart run in all environments. Only the values file and the Terraform variables change ([architecture](02-architecture.md), section 9.5). The Terraform monitoring module creates the same alarm definitions in each environment. The thresholds and the routing come from the variables: for example, the replica minimum is 1 in `dev`, and only `prod` sends P1 alarms to the paging service.

## 8. Delivery pipeline

The team uses GitHub Actions. The documentation check workflow ([docs.yml](../.github/workflows/docs.yml)) already exists. The application workflows follow the same style.

```mermaid
flowchart LR
  pr["Pull request"] --> ci["CI workflow<br/>lint, unit, API and<br/>cross-tenant tests,<br/>security checks, docs:check"]
  ci --> merge["Merge to main"]
  merge --> build["Build workflow<br/>images and SPA, scan,<br/>SBOM, push to ECR"]
  build --> dev["Deploy to dev<br/>migration Job,<br/>Helm upgrade, SPA"]
  dev --> it["Integration tests"]
  it --> stg["Deploy to staging"]
  stg --> perf["Security tests,<br/>load test (k6) and<br/>failure tests"]
  perf --> approve{"Manual approval"}
  approve -->|"yes"| prod["Deploy to prod<br/>migration Job,<br/>rolling update, SPA"]
  prod --> smoke["Smoke test and<br/>Synthetics probe"]
  smoke -->|"fail"| rollback["Helm rollback<br/>to the previous digest"]
```

| Stage | What happens | Gate |
|---|---|---|
| Pull request | `npm ci` with the lock file. Lint, type check, unit tests. API tests against the OpenAPI examples. The cross-tenant test suite (REQ-SEC-002) on the Docker Compose stack of the local environment. `npm run docs:check`. Dependency audit and the license allow-list check (MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC). Secret scanning and static analysis for `bypassSecurityTrust*`. A check for GitHub Actions that are not pinned to a commit SHA. | All checks green and one review |
| Build | Build one image per service. Tag it with the commit SHA and record its digest. Scan with Amazon ECR. Create an SBOM. Build the SPA once (file names with content hashes). | No critical vulnerability |
| `dev` | The migration Job of each changed service, then `helm upgrade` with the image digest, then the SPA upload | Integration tests and smoke test |
| `staging` | Same, with the same image digests and SPA files. Then the CSP header test, the NetworkPolicy and forged header test, the k6 load test and the failure tests FT-1, FT-4, FT-6 and FT-8 ([resiliency model](06-resiliency-model.md), section 8). | p95 and error targets (REQ-PERF-001). All tests green. |
| `prod` | Manual approval. Then the migration Job and a rolling update, one service at a time, with the same image digests. Then the SPA upload. | No 5xx because of the rollout (REQ-AVAIL-001) |
| Rollback | `helm rollback` to the previous revision, which deploys the previous image digest again. The schema change of the release is only an expansion, so the previous image works with it and no down migration is needed. For the SPA, the pipeline uploads the previous `index.html` again and invalidates it. | — |

**Database migrations.** A Helm `pre-install` and `pre-upgrade` hook Job of each service runs its migrations before the new pods start. The Job connects as the owner user of the database, not as the service user ([architecture](02-architecture.md), section 7.2). Each migration follows expand and contract:

1. Release N expands the schema: new tables, new nullable columns, new indexes (created concurrently). The previous image still works.
1. Release N+1 contracts the schema: it removes the old columns and tables after no running version uses them.
1. If the Job fails, Helm stops the upgrade, and the old pods keep running.

**SPA deployment.** After the services of the environment are updated, the pipeline does these steps:

1. Upload the hashed files to the S3 bucket of the environment. The old hashed files stay, so open browser sessions keep working.
1. Upload `index.html` with `Cache-Control: no-cache`.
1. Create a CloudFront invalidation of `/index.html`.
1. Run the smoke test of the SPA.

Terraform changes run in a separate workflow: `terraform plan` on a pull request (the plan is a comment), and `terraform apply` after the merge, with a manual approval for `prod`. The team upgrades the EKS version at least once every 12 months, so the cluster stays in standard support. The cost in [section 9.3](#93-cost-estimate-production-initial) assumes standard support.

## 9. Scaling, backup and cost

### 9.1 Scaling

| Layer | How it scales | Limit |
|---|---|---|
| Pods | HPA on CPU (metrics-server). KEDA on CPU and on the Kafka consumer lag for `notification-service`. | Maximum replicas in [section 5](#5-kubernetes-workloads) |
| Nodes | Cluster Autoscaler adds nodes when pods cannot be scheduled | 9 nodes |
| RDS | Vertical: change the instance class (a short failover) | Storage autoscaling to 500 GiB |
| MSK | Add brokers or increase storage | 12 partitions per topic limit the consumers |
| ElastiCache | Add shards (online resharding) | — |
| CloudFront, S3, Cognito, SES | Managed | SES sending quota must grow with the number of users |

### 9.2 Backup and recovery

| Resource | Backup | Recovery objective |
|---|---|---|
| RDS | Automated daily snapshot and transaction logs every 5 min, 7 days retention in `eu-central-1` (point-in-time recovery). Cross-Region automated backups replication to `eu-west-1`: snapshots and transaction logs, 7 days retention, encrypted with a KMS key in `eu-west-1`. Thus personal data stays in a backup for at most 7 days after its deletion ([data model](05-data-model.md), section 5.2). A full restore of `analytics_db` uses its own backup and a Kafka replay of the last 7 days. | RPO 5 min and RTO 1 h per database for an operator error or corruption ([resiliency model](06-resiliency-model.md), section 6) |
| MSK | None. Topics keep 7 days of events. The outbox can publish again. | — |
| ElastiCache | None. Redis holds only rebuildable data. | — |
| S3 (SPA files) | Versioning. The pipeline can rebuild the files from Git. | Minutes |
| Container images | ECR cross-Region replication to `eu-west-1` | — |
| Secrets | Replicas of the `X-Principal` signing key and the VAPID key in `eu-west-1`. A new VAPID key makes all stored push subscriptions invalid. | — |
| Terraform state | S3 versioning and S3 cross-Region replication to `eu-west-1` | — |
| Cognito user pool | No backup. Cognito cannot export passwords or TOTP secrets. | See the region rebuild below |
| Region failure | No running stack in `eu-west-1` in v1. A manual rebuild uses the copies above (steps below). | RPO target 15 min (delay of the transaction log replication, not tested in v1). No RTO in v1 (manual rebuild). |

A rebuild after a region failure needs these steps:

1. Apply the Terraform stack in `eu-west-1` with the replicated state.
1. Restore the 5 databases from the cross-Region automated backups.
1. Deploy the services with the images from the ECR replicas.
1. Use the replica secrets of the `X-Principal` signing key and the VAPID key.
1. Use the SES identity in `eu-west-1`. It must be verified and have production access. The team prepares it in advance, because production access needs an AWS support request.
1. Create a new Cognito user pool. Import the users from the restored `organization_db`, with a forced password reset and a new TOTP enrollment.
1. Run a job that maps each old `sub` to the new `sub` by email, and updates the user IDs in all service databases.
1. Deploy the SPA with the domain and the app client ID of the new user pool.
1. Change the origin of the `api.` distribution to the new ALB. The Route 53 records stay, because they point to CloudFront.

### 9.3 Cost estimate (production, initial)

The estimate uses the public on-demand list prices of `eu-central-1` (Frankfurt) in November 2026 and 730 hours per month. It is approximate. The team checks it again with the AWS Pricing Calculator before the first release. The usage-based lines assume about 50 million API requests, 1 000 to 2 000 monthly active users and 50 to 100 GB of logs per month.

| Item | Approximate monthly cost (USD) |
|---|---|
| EKS control plane (standard support, 0.10 USD/h) | 73 |
| 3 to 5 `m6i.large` nodes (0.115 USD/h each) | 250 to 420 |
| EBS root volumes of the nodes (50 GiB gp3 each) | 15 to 25 |
| 5 RDS Multi-AZ instances (4 × `db.t4g.medium` at 0.149 USD/h, 1 × `db.m6g.large` at 0.379 USD/h) and 5 × 100 GiB Multi-AZ gp3 storage | 850 |
| MSK (3 `kafka.m5.large` brokers at 0.252 USD/h, 3 × 100 GiB storage) | 590 |
| ElastiCache (2 shards, 1 replica each: 4 × `cache.t4g.small` at 0.036 USD/h) | 105 |
| 3 NAT gateways and data processing | 115 to 130 |
| 8 interface VPC endpoints in 3 zones (0.012 USD/h each) and data processing | 210 to 220 |
| ALB | 30 to 50 |
| CloudFront (requests and data transfer) | 50 to 80 |
| AWS WAF (2 web ACLs) and Route 53 | 45 to 55 |
| CloudWatch: logs, metrics, alarms, dashboards, Container Insights, MSK per-broker metrics, RDS Enhanced Monitoring | 150 to 300 |
| CloudWatch Synthetics (1 canary in `eu-central-1`, every 60 s, 0.0016 USD per run) | 70 to 90 |
| X-Ray (tail-sampled traces), Secrets Manager, KMS | 40 to 60 |
| GuardDuty, Security Hub, CloudTrail | 50 to 100 |
| Cognito Plus feature plan (0.02 USD per monthly active user) | 20 to 40 |
| Amazon QuickSight Enterprise (2 to 3 authors at 24 USD, 5 to 10 readers at 3 USD) | 60 to 100 |
| ECR, S3, SNS, SES, AWS Chatbot | 10 to 20 |
| Disaster recovery copies in `eu-west-1` (RDS backup replication, ECR and S3 replication, replica secrets, keys) | 20 to 40 |
| On-call paging service (external subscription, for example PagerDuty for 3 users) | 60 to 80 |
| Total | About 2 800 to 3 450 |

The largest item is Amazon RDS (about 850 USD, a quarter to a third of the total), then Amazon MSK (about 590 USD). RDS, MSK and the nodes are more than half of the cost. Savings Plans and reserved instances can lower the node, RDS and ElastiCache lines later. For a student demonstration, the `dev` environment uses Redpanda on EKS (1 broker) instead of Amazon MSK and `db.t4g.micro` single-AZ instances (0.019 USD/h each), and the team shuts down `staging` outside the test windows. [ADR-0001](adr/0001-architecture-style.md) lists the cost of this architecture as a known trade-off.

## 10. Related documents

| Document | Content |
|---|---|
| [Architecture](02-architecture.md) | Logical containers, AWS mapping |
| [Data model](05-data-model.md) | Database users, retention of personal data in backups |
| [Resiliency model](06-resiliency-model.md) | Failure behavior, RTO and RPO, failure tests |
| [Security model](07-security-model.md) | Network, IAM and encryption controls, threats |
| [Analytics model](09-analytics-model.md) | QuickSight dashboards, daily copy of the CloudWatch counters |
| [Monitoring and alerting model](10-monitoring-alerting-model.md) | CloudWatch metrics and alarms for these resources, alert routing |
| [Documentation workflow](../.github/workflows/docs.yml) | The existing GitHub Actions workflow |
