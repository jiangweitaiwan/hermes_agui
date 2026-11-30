
"""Effective IAM checks shared by rolling and clean; unknown results fail closed."""
import json
import os
from urllib.request import Request, urlopen
from scripts.ci.clean_bootstrap import access_token
from scripts.ci.llm_rollout import require


def denied(account, resource, permission):
    project = os.environ["GCP_PROJECT_ID"]

    request = Request(
        'https://policytroubleshooter.googleapis.com/v1/iam:troubleshoot',
        data=json.dumps({
            'accessTuple': {
                'principal': account,
                'fullResourceName': resource,
                'permission': permission
            }
        }).encode(),
        headers={
            'Authorization': 'Bearer ' + access_token(),
            'Content-Type': 'application/json',
            'X-Goog-User-Project': project
        }
    )

    with urlopen(request, timeout=30) as response:
        require(
            json.load(response).get('access') == 'DENIED',
            'Deployment authority is accessible, or IAM result is unknown'
        )


def journal_boundary(bucket, accounts, operation):
    with urlopen(
        Request(
            'https://storage.googleapis.com/storage/v1/b/' + bucket,
            headers={'Authorization': 'Bearer ' + access_token()}
        ),
        timeout=30
    ) as response:
        metadata = json.load(response)

    require(
        metadata.get('iamConfiguration', {})
        .get('uniformBucketLevelAccess', {})
        .get('enabled'),
        'Journal requires uniform IAM'
    )

    for name in (
        'deployment-journal/active.json',
        'deployment-journal/clean/' + operation + '.json',
        'deployment-journal/credentials/' + operation + '.json'
    ):
        resource = (
            '//storage.googleapis.com/projects/_/buckets/'
            + bucket + '/objects/' + name
        )

        for account in sorted(accounts):
            for permission in (
                'storage.objects.create',
                'storage.objects.delete'
            ):
                denied(account, resource, permission)
