"""OpenRouter credentials rotate at run boundaries without changing model releases."""
from copy import deepcopy

import pytest

from hermes_agui.core import AgentConfig, HermesAgentService
from hermes_agui.core.llm_registry import native_settings, parse_registry
from tests.fakes.fake_llm_provider import FakeLLMServer, Text, write_hermes_home
from tests.hermes_agui.test_llm_registry import compatible_registry


def registry():
    value = compatible_registry("https://openrouter.ai/api/v1")
    value["providers"][0]["id"] = "openrouter"
    value["models"][0].update(provider="openrouter", model="vendor/new-model:free")
    return value


def test_manual_model_keeps_endpoint_and_embedding_restrictions():
    value = registry()
    parse_registry(value)
    for model in ["", "white space", "vendor/model?key=secret"]:
        bad = deepcopy(value)
        bad["models"][0]["model"] = model
        with pytest.raises(ValueError):
            parse_registry(bad)
    bad = deepcopy(value)
    bad["providers"][0]["baseUrl"] = "https://other.example/v1"
    with pytest.raises(ValueError):
        parse_registry(bad)


def test_same_release_new_run_rebuilds_native_client_for_rotated_secret(tmp_path, monkeypatch):
    from hermes_agui.core import llm_registry, managed_llm, llm_credentials

    with FakeLLMServer([Text("first"), Text("second")]) as server:
        home = write_hermes_home(tmp_path / "profile", server.base_url)
        value = registry()
        current = ["synthetic-first", "versions/1"]
        monkeypatch.setattr(llm_credentials, "read_openrouter", lambda _secret: tuple(current))
        # Only the test wire uses loopback; production endpoint and SSRF validation stay intact.
        def local_settings(*args):
            return {**native_settings(*args), "base_url": server.base_url}
        monkeypatch.setattr(llm_registry, "native_settings", local_settings)
        monkeypatch.setattr(managed_llm, "managed_agent_type", lambda native: native)
        config = AgentConfig(home, tmp_path, llm_registry=value,
            llm_control={"mode": "managed", "credentialSecret": "projects/demo/secrets/openrouter"},
            enabled_toolsets=("todo",), agent_options={"skip_background_review": True, "max_iterations": 2})
        with HermesAgentService(config) as service:
            one = service.run("thread", "first message", registry=value, release_id="same")
            first_agent = service._sessions.find("thread").agent
            current[:] = ["synthetic-second", "versions/2"]
            two = service.run("thread", "continue", registry=value, release_id="same")
            second_agent = service._sessions.find("thread").agent
            assert first_agent is not second_agent
            assert second_agent.api_key == "synthetic-second"
        assert one["completed"] and two["completed"]
        assert one["native_session_id"] == two["native_session_id"]
        assert any(m.get("content") == "first message" for m in server.main_requests()[1]["messages"])


def test_secret_manager_values_are_fresh_and_errors_are_sanitized(monkeypatch):
    import base64
    import google.auth
    from google.auth.transport import requests
    from requests.exceptions import RequestException
    from hermes_agui.core.llm_credentials import read_openrouter

    current = ["synthetic-first", "version/1"]
    monkeypatch.setattr(google.auth, "default", lambda **_: (object(), "demo"))

    class Session:
        def __init__(self, _credentials):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def get(self, _url, **_kwargs):
            if current[0] == "fail":
                raise RequestException("synthetic-private-response")
            return self

        def raise_for_status(self):
            pass

        def json(self):
            return {"payload": {"data": base64.b64encode(current[0].encode()).decode()}, "name": current[1]}

    monkeypatch.setattr(requests, "AuthorizedSession", Session)
    secret = "projects/demo/secrets/openrouter"
    assert read_openrouter(secret, fresh=True) == ("synthetic-first", "version/1")
    current[:] = ["synthetic-second", "version/2"]
    assert read_openrouter(secret, fresh=True) == ("synthetic-second", "version/2")
    current[0] = "fail"
    with pytest.raises(ValueError, match="^OpenRouter credential unavailable$"):
        read_openrouter(secret, fresh=True)
