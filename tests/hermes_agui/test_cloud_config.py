"""Trusted cloud configuration parses without creating resources or using credentials."""

from pathlib import Path

import pytest
from fastapi import FastAPI

from hermes_agui.cloud_host import configure_cloud_host
from hermes_agui.host import load_host


def test_cloud_host_requires_durable_backend(monkeypatch):
    monkeypatch.setenv("AGUI_STORAGE_BACKEND", "local")
    with pytest.raises(ValueError, match="durable"):
        configure_cloud_host(FastAPI(), {"hosts": ["host.run.app"]}, None)
    monkeypatch.setenv("AGUI_STORAGE_BACKEND", "gcp")
    with pytest.raises(ValueError, match="exact"):
        configure_cloud_host(FastAPI(), {"hosts": ["*.run.app"]}, object())


def test_host_template_uses_real_configuration_parser(monkeypatch):
    monkeypatch.setenv("AGUI_STORAGE_BACKEND", "gcp")
    for key in ("AGUI_HOST_MANAGEMENT_TOKEN", "OPENROUTER_API_KEY", "AGUI_DELEGATION_TOKEN"):
        monkeypatch.setenv(key, "local-test-value")
    monkeypatch.setattr("hermes_agui.storage.host_settings.load_adapters", lambda prefix: (object(), object()))
    observed = {}

    def build(bots, **options):
        observed.update(options)
        return FastAPI()

    monkeypatch.setattr("hermes_agui.server.create_host", build)
    app = load_host(Path(__file__).resolve().parents[2] / "deploy/gcp/host.example.yaml")
    assert app.state.cloud
    assert observed["management"].templates["assistant"].toolsets == ("memory", "skills")
    assert observed["delegation"].audience == "https://RUNTIME_SERVICE.run.app"
    assert observed["storage"].graph_completions


@pytest.mark.parametrize("credential_secret", [None, "projects/demo/secrets/openrouter"])
def test_managed_host_starts_with_optional_credential_secret(tmp_path, monkeypatch, credential_secret):
    import json
    from utils import load_yaml_file_readonly

    config = load_yaml_file_readonly(Path(__file__).resolve().parents[2] / "deploy/gcp/host.managed.example.yaml")
    config.pop("cloud", None)
    config.pop("delegation", None)
    config.pop("storage", None)
    config["management"]["root"] = str(tmp_path / "managed")
    if credential_secret is None:
        config["llmControl"].pop("credentialSecret", None)
    else:
        config["llmControl"]["credentialSecret"] = credential_secret
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setenv("AGUI_STORAGE_BACKEND", "local")
    monkeypatch.setenv("AGUI_HOST_MANAGEMENT_TOKEN", "synthetic-management-token")
    monkeypatch.setattr("hermes_agui.core.managed_llm.ready_host", lambda policy: None)
    filename = tmp_path / "host.yaml"
    filename.write_text(json.dumps(config))
    app = load_host(filename)
    assert isinstance(app, FastAPI)
    assert any(route.path == "/health" for route in app.routes)
