# Pilot VM layout (single India-region environment, no Kubernetes)

services:
  web: 1 replica, 1 vCPU / 1 GB
  api: 1 replica, 2 vCPU / 2-4 GB
  worker: 1 replica, 1-2 vCPU / 2 GB
  realtime: 1 replica, 2-4 vCPU / 4-8 GB, MAX_CONCURRENT_CALLS=2
  postgres: managed 2 vCPU / 4 GB with PITR
  object storage: India-region bucket

TLS terminates at the load balancer. Secrets come from the host secret manager.
PostgreSQL is not run in the application VM when a managed database is available.
