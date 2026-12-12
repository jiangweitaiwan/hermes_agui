#!/usr/bin/env bash
# Build only committed source; never upload the operator's working directory.
set -euo pipefail
umask 022
: "${GCP_PROJECT:?}" "${GCP_REGION:?}" "${IMAGE_PREFIX:?}" "${BUILD_SOURCE_BUCKET:?}"
root=$(git rev-parse --show-toplevel)
cd "$root"
test -z "$(git status --porcelain --untracked-files=normal)" || { echo 'Commit or remove working-tree changes before building' >&2; exit 1; }
commit=$(git rev-parse HEAD)
source_dir=$(mktemp -d)
chmod 755 "$source_dir"
archive=$(mktemp --suffix=.tgz)
trap 'rm -rf "$source_dir"; rm -f "$archive"' EXIT
git archive HEAD | tar -xp -C "$source_dir"
source_hash=$(python3 scripts/ci/source_identity.py create "$source_dir")
tar -czf "$archive" -C "$source_dir" .
source_uri="gs://$BUILD_SOURCE_BUCKET/build-source/$commit-$source_hash.tgz"
# Small resumable chunks work through the managed outbound proxy.
CLOUDSDK_STORAGE_UPLOAD_CHUNK_SIZE=262144 CLOUDSDK_STORAGE_RESUMABLE_THRESHOLD=262144 gcloud storage cp - "$source_uri" \
  --project="$GCP_PROJECT" < "$archive"
gcloud builds submit "$source_uri" --project="$GCP_PROJECT" --region="$GCP_REGION" \
  --gcs-source-staging-dir="gs://$BUILD_SOURCE_BUCKET/build-source" \
  --config="$source_dir/deploy/gcp/cloudbuild.llm-images.yaml" \
  --substitutions="_IMAGE_PREFIX=$IMAGE_PREFIX,_IMAGE_TAG=$commit,_SOURCE_COMMIT=$commit,_SOURCE_SHA256=$source_hash"
for image in hermes-host hermes-runtime; do
  gcloud artifacts docker images describe "$IMAGE_PREFIX/$image:$commit" \
    --project="$GCP_PROJECT" --format='value(image_summary.fully_qualified_digest)'
done
