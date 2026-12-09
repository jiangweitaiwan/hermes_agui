"""Deployment-owned credentials with a fixed, process-local 60 second TTL."""
import base64
import re
import threading
import time
from concurrent.futures import Future

_TTL = 60
_cache = {}
_pending = {}
_lock = threading.Lock()


def invalidate_openrouter(secret):
    with _lock:
        _cache.pop(secret, None)
        _pending.pop(secret, None)


def read_openrouter(secret, *, fresh=False):
    if fresh:
        return read_fresh_openrouter(secret)
    with _lock:
        cached = _cache.get(secret)
        if cached and time.monotonic() < cached[1]:
            return cached[0]
        pending = _pending.get(secret)
        owner = pending is None
        if owner:
            pending = Future()
            _pending[secret] = pending
    if not owner:
        return pending.result()
    try:
        value = read_fresh_openrouter(secret)
        with _lock:
            if _pending.get(secret) is pending:
                _cache[secret] = (value, time.monotonic() + _TTL)
        pending.set_result(value)
        return value
    except Exception as error:
        pending.set_exception(error)
        raise
    finally:
        with _lock:
            if _pending.get(secret) is pending:
                del _pending[secret]


def read_fresh_openrouter(secret):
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
