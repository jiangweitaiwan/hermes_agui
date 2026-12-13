#!/usr/bin/env bash
# Read-only, bounded discovery. No secret values or literal env are emitted.
# DB ledgers/fences/grants and provenance require separate approved read-only inspection.
set -euo pipefail
: "${GCP_PROJECT:?}" "${GCP_REGION:?}"
cd "$(git rev-parse --show-toplevel)"
git log -1 --format='%H %s'
git status --short
# Describe every service/revision: latestReady alone does not prove serving traffic/digest.
service_names=$(gcloud run services list --project="$GCP_PROJECT" --region="$GCP_REGION" --format='value(metadata.name)')
mapfile -t services <<< "$service_names"
gcloud run services list --project="$GCP_PROJECT" --region="$GCP_REGION" \
  --format='json(metadata.name,status.latestReadyRevisionName,status.traffic,status.url)'
for service in "${services[@]}"; do
  test -n "$service" || continue
  gcloud run services describe "$service" --project="$GCP_PROJECT" --region="$GCP_REGION" \
    --format='json(metadata.name,spec.template.spec.serviceAccountName,spec.template.spec.containers.image,spec.template.spec.containers.env.name,spec.template.spec.containers.env.valueFrom,spec.template.spec.volumes.secret,status)'
  gcloud run revisions list --service="$service" --project="$GCP_PROJECT" --region="$GCP_REGION" \
    --format='json(metadata.name,spec.containers.image,status.imageDigest,status.conditions)'
done
jobs=$(gcloud run jobs list --project="$GCP_PROJECT" --region="$GCP_REGION" --format='value(metadata.name)')
while IFS= read -r job; do
  test -n "$job" || continue
  gcloud run jobs describe "$job" --project="$GCP_PROJECT" --region="$GCP_REGION" \
    --format='json(metadata.name,spec.template.spec.template.spec.serviceAccountName,spec.template.spec.template.spec.containers.image,spec.template.spec.template.spec.containers.env.name,spec.template.spec.template.spec.containers.env.valueFrom,spec.template.spec.template.spec.volumes.secret,status)'
  gcloud run jobs executions list --job="$job" --limit=10 --project="$GCP_PROJECT" --region="$GCP_REGION" \
    --format='json(metadata.name,spec.template.spec.containers.image,status.conditions,status.startTime,status.completionTime,status.runningCount,status.failedCount,status.succeededCount)'
done <<< "$jobs"
gcloud tasks queues list --project="$GCP_PROJECT" --location="$GCP_REGION" \
  --format='json(name,state,rateLimits,retryConfig)'
# Exclude HTTP headers/body (may contain authorization material).
gcloud scheduler jobs list --project="$GCP_PROJECT" --location="$GCP_REGION" \
  --format='json(name,state,schedule,timeZone,httpTarget.uri,httpTarget.oidcToken.serviceAccountEmail,httpTarget.oidcToken.audience)'
# Exclude build substitutions/log contents; fetch source identity for selected builds separately.
gcloud builds list --project="$GCP_PROJECT" --region="$GCP_REGION" --limit=20 \
  --format='json(id,status,createTime,finishTime,results.images)'
gcloud builds list --project="$GCP_PROJECT" --region="$GCP_REGION" --ongoing \
  --format='json(id,status,createTime)'
