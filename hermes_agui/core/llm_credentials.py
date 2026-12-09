"""Deployment-owned Secret Manager credential resolution; never cache key values."""
import base64
import re


def read_openrouter(secret):
    if not isinstance(secret, str) or not re.fullmatch(r"projects/[a-zA-Z0-9-]+/secrets/[a-zA-Z0-9_-]+", secret):
        raise ValueError("OpenRouter credential storage is not configured")
    from google.auth import default
    from google.auth.exceptions import GoogleAuthError
    from requests.exceptions import RequestException
    from google.auth.transport.requests import AuthorizedSession

    try:
        credentials, _ = default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        with AuthorizedSession(credentials) as session:
            response = session.get(
                f"https://secretmanager.googleapis.com/v1/{secret}/versions/latest:access",
                timeout=5, allow_redirects=False,
            )
            response.raise_for_status()
            data = response.json()
        key = base64.b64decode(data["payload"]["data"], validate=True).decode("ascii")
        if not re.fullmatch(r"[\x21-\x7e]{1,4096}", key) or not isinstance(data["name"], str):
            raise ValueError("Invalid credential")
        return key, data["name"]
    except (GoogleAuthError, RequestException, ValueError, KeyError, TypeError):
        raise ValueError("OpenRouter credential unavailable") from None
