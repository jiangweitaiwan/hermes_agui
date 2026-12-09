from concurrent.futures import ThreadPoolExecutor
import threading

import pytest
from hermes_agui.core import llm_credentials as c


def test_fixed_ttl_fresh_and_failure(monkeypatch):
    secret = "projects/test/secrets/cache-unit"
    c.invalidate_openrouter(secret)
    now = [0]
    calls = []
    value = [("synthetic", "v1")]

    def read(_secret):
        calls.append(_secret)
        if isinstance(value[0], Exception):
            raise value[0]
        return value[0]

    monkeypatch.setattr(c.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(c, "read_fresh_openrouter", read)
    assert c.read_openrouter(secret) == value[0]
    now[0] = 59
    assert c.read_openrouter(secret) == value[0]
    assert len(calls) == 1
    value[0] = ("new", "v2")
    assert c.read_openrouter(secret, fresh=True) == value[0]
    assert c.read_openrouter(secret)[1] == "v1"
    now[0] = 60
    assert c.read_openrouter(secret)[1] == "v2"
    now[0] = 120
    value[0] = ValueError("unavailable")
    with pytest.raises(ValueError, match="unavailable"):
        c.read_openrouter(secret)
    c.invalidate_openrouter(secret)


def test_concurrent_refresh_and_rotation(monkeypatch):
    secret = "projects/test/secrets/cache-concurrent"
    c.invalidate_openrouter(secret)
    started, finish = threading.Event(), threading.Event()
    calls = []

    def read(_secret):
        calls.append(_secret)
        started.set()
        assert finish.wait(5)
        return "synthetic", "v1"

    monkeypatch.setattr(c, "read_fresh_openrouter", read)
    with ThreadPoolExecutor(max_workers=4) as pool:
        first = pool.submit(c.read_openrouter, secret)
        assert started.wait(5)
        others = [pool.submit(c.read_openrouter, secret) for _ in range(3)]
        finish.set()
        assert [f.result() for f in [first, *others]] == [("synthetic", "v1")] * 4
    assert len(calls) == 1
    c.invalidate_openrouter(secret)
    started.clear()
    finish.clear()
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(c.read_openrouter, secret)
        assert started.wait(5)
        c.invalidate_openrouter(secret)
        finish.set()
        pending.result()
    monkeypatch.setattr(c, "read_fresh_openrouter", lambda _: ("new", "v2"))
    assert c.read_openrouter(secret)[1] == "v2"
    c.invalidate_openrouter(secret)
