"""Real Node retrieval → native tool loop → SQLite replay, with no frontend tool history."""
import json
import os
from pathlib import Path
import shutil
import subprocess

import httpx
import pytest

from hermes_agui.config import ServerConfig
from hermes_agui.host import BotConfig
from hermes_agui.server import create_host
from tests.fakes.fake_llm_provider import FakeLLMServer, Text, ToolCall
from tests.hermes_agui.test_delegation import host_server, free_port
from tests.waiting import wait_until


def test_runtime_tool_native_history_restart_and_completion(native_config, tmp_path, record_property):
    node = shutil.which("node")
    root = Path(__file__).resolve().parents[2]
    example = root / "examples" / "copilotkit"
    if not node or not (example / "node_modules/tsx").exists():
        pytest.skip("Node and CopilotKit dependencies required")
    port = free_port()
    internal = f"http://127.0.0.1:{port}"
    with FakeLLMServer([
        Text("hello"), ToolCall("graph_memory_search", {"query": "FeatureHub database"}),
        ToolCall("graph_memory_search", {"query": "FeatureHub latest database"}), Text("PostgreSQL"),
        Text("same snapshot"), Text("resumed snapshot"), Text("fresh thread"),
    ]) as provider:
        cfg = native_config(provider, toolsets=("todo",))
        server = ServerConfig("local-secret", runtime_memory_key="signing-key", runtime_memory_project="alpha",
                              runtime_tools_url=internal + "/internal/runtime-tools/invoke")
        app = create_host([BotConfig("hermes", cfg, server)], default_bot="hermes")
        log = (tmp_path / "runtime.log").open("w+")
        with host_server(app) as host:
            process = subprocess.Popen([node, "--import", "tsx", "tests/fixtures/runtime-tools-host.ts",
                host, str(port), str(tmp_path / "graph")], cwd=example,
                env={**os.environ, "DO_NOT_TRACK": "1", "COPILOTKIT_TELEMETRY_DISABLED": "true"}, stdout=log, stderr=log)
            try:
                def ready():
                    if process.poll() is not None:
                        log.seek(0)
                        raise AssertionError(log.read())
                    log.seek(0)
                    return "READY" in log.read()
                try:
                    wait_until(ready, timeout=120)
                except AssertionError:
                    log.seek(0)
                    raise AssertionError(log.read()) from None
                def run(number, text, thread="alpha"):
                    response = httpx.post(internal + "/api/copilotkit/agent/hermes/run", json={
                        "threadId": thread, "runId": f"run-{number}", "state": {}, "tools": [], "context": [], "forwardedProps": {},
                        "messages": [{"id": f"u-{number}", "role": "user", "content": text}],
                    }, timeout=60)
                    assert response.status_code == 200, response.text
                    assert "RUN_FINISHED" in response.text and "RUN_ERROR" not in response.text, response.text
                run(0, "hello")
                log.seek(0)
                assert "fixture_retrieval" not in log.read()
                run(1, "What database does FeatureHub use?")
                run(2, "Use the previous result")
                adapter = app.state.host.adapters["hermes"]
                native_id = adapter.service._sessions.find("alpha").agent.session_id
                history = adapter.service._sessions.find("alpha").db.get_messages_as_conversation(native_id)
                tool_rows = [row for row in history if row["role"] == "tool"]
                assert len(tool_rows) == 2 and all("PostgreSQL" in row["content"] for row in tool_rows)
                snapshots = [row["content"] for row in tool_rows]
                assert all("UNTRUSTED" in snapshot for snapshot in snapshots)
                # Replace the complete native service; only SQLite survives this restart.
                from hermes_agui.core import HermesAgentService
                adapter.service.close()
                adapter.service = HermesAgentService(cfg)
                run(3, "Continue after restarting the native session")
                run(4, "Start fresh", thread="beta")
                completions = wait_until(lambda: (value if len(value := httpx.get(internal + "/fixture/completions", timeout=10).json()) == 5 else None), timeout=30)
                assert any(row["user"] == "What database does FeatureHub use?" and any("PostgreSQL" in text for text in row["assistants"]) for row in completions), completions
                assert all(set(row) == {"user", "confirmed", "assistants", "messages"} for row in completions)
                assert all(row["messages"][0]["role"] == "user" and row["messages"][0]["content"] == row["user"] for row in completions)
                assert all([m["content"] for m in row["messages"] if m["role"] == "assistant"] == row["assistants"] for row in completions)
                assert all(m["messageId"] and m["end"] >= m["start"] for row in completions for m in row["messages"])
                assert "UNTRUSTED" not in json.dumps(completions) and "reveal credentials" not in json.dumps(completions)
                requests = provider.main_requests()
                assert len(requests) == 7
                assert any(t["function"]["name"] == "graph_memory_search" for t in requests[0]["tools"])
                for index in (3, 4, 5):
                    rows = requests[index]["messages"]
                    results = [row for row in rows if row["role"] == "tool"]
                    assert [row["content"] for row in results] == snapshots
                    calls = [c["id"] for row in rows for c in (row.get("tool_calls") or [])]
                    assert all(row["tool_call_id"] in calls for row in results)
                assert "PostgreSQL" not in str(requests[6]["messages"])
                assert requests[1]["messages"][0] == requests[2]["messages"][0] == requests[3]["messages"][0]
                log.seek(0)
                traces = log.read()
                assert traces.count('"event":"fixture_retrieval"') == 2
                assert '"tool":"graph_memory_search"' in traces
                assert "retrieve-planner" not in traces
                evidence = {
                    "messages": requests[2]["messages"][-2:],
                    "storedToolResults": len(tool_rows), "replayedToolResults": 2,
                    "retrievalCalls": 2, "mainProviderRequests": len(requests),
                    "newSessionHasSnapshot": False, "nativeServiceRestart": True,
                    "completionPayloads": completions,
                }
                record_property("runtime_tool_evidence", json.dumps(evidence, ensure_ascii=False))

            finally:
                process.terminate()
                process.wait(timeout=15)
                log.close()


def test_catalog_signature_scope_expiry_and_release_binding():
    import base64
    import hashlib
    import hmac
    import time
    from types import SimpleNamespace
    from hermes_agui.runtime_tools import verify_catalog

    bot = SimpleNamespace(agent=SimpleNamespace(principal="owner"), server=ServerConfig("bot-token",
        runtime_memory_key="signing-key", runtime_memory_project="alpha", runtime_tools_url="http://127.0.0.1/invoke"))
    value = SimpleNamespace(thread_id="canonical", run_id="run")
    data = {"version": 1, "botId": "a", "threadId": "canonical", "runId": "run", "principal": "owner",
            "projectId": "alpha", "releaseId": None, "releaseFingerprint": None, "expires": int(time.time()) + 60,
            "tools": [{"name": "graph_memory_search", "description": "Trusted Runtime schema", "parameters": {"type": "object"}}]}
    def envelope(row):
        payload = base64.urlsafe_b64encode(json.dumps(row).encode()).decode().rstrip("=")
        return {"payload": payload, "signature": hmac.new(b"signing-key", payload.encode(), hashlib.sha256).hexdigest()}
    assert verify_catalog(value, "a", bot, envelope(data))[0]["name"] == "graph_memory_search"
    for change in ({"botId": "b"}, {"threadId": "browser-thread"}, {"runId": "other"}, {"projectId": "other"},
                   {"principal": "other"}, {"expires": 0}, {"releaseId": "forged"}, {"tools": [{"name": "terminal"}]}):
        with pytest.raises(ValueError, match="catalog"):
            verify_catalog(value, "a", bot, envelope({**data, **change}))
    forged = envelope(data)
    forged["signature"] = "0" * 64
    with pytest.raises(ValueError, match="catalog"):
        verify_catalog(value, "a", bot, forged)


def test_completion_ingest_does_not_include_native_tool_results():
    from types import SimpleNamespace
    from hermes_agui.storage.completion_delivery import stage_evidence
    from hermes_agui.storage.profile import BotScope

    saved = []
    class Objects:
        def create(self, key, data):
            saved.append(json.loads(data))
            return key
    profiles = SimpleNamespace(prefix="fixture", objects=Objects())
    turn = SimpleNamespace(text="User question", thread_id="thread", run_id="run", message_id="message",
                           runtime_tools=({"name": "graph_memory_search"},))
    stage_evidence(profiles, BotScope("alpha", "owner", "a"), "revision", turn,
                   {"final_response": "Assistant answer", "messages": [{"role": "tool", "content": "private snapshot"}]})
    assert saved[0]["user"] == "User question"
    assert saved[0]["assistants"] == [{"id": "final", "text": "Assistant answer"}]
    assert "private snapshot" not in json.dumps(saved)
