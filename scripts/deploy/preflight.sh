#!/usr/bin/env bash
# Read-only inventory. Operator must additionally inspect DB/admission and journal.
set -euo pipefail
: "${GCP_PROJECT:?}" "${GCP_REGION:?}"
git log -1 --format='%H %s'
git status --short
gcloud run services list --project="$GCP_PROJECT" --region="$GCP_REGION" \
  --format='table(metadata.name,status.latestReadyRevisionName,status.url)'
gcloud run jobs list --project="$GCP_PROJECT" --region="$GCP_REGION"
gcloud tasks queues list --project="$GCP_PROJECT" --location="$GCP_REGION"
gcloud scheduler jobs list --project="$GCP_PROJECT" --location="$GCP_REGION"
gcloud builds list --project="$GCP_PROJECT" --region="$GCP_REGION" --ongoing
