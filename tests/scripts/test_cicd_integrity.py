"""Tampering or unreviewed migrations cannot become a verified release."""

import hashlib
import json
import subprocess
from pathlib import Path

import pytest

from scripts.ci.docs_only import docs_only
from scripts.ci.migration_gate import GRANTS, ROOTS, inventory, verify as verify_sql
from scripts.ci.python_audit import validate_report
from scripts.ci.source_identity import MANIFEST, hashes, verify


def test_audit_requires_real_results_and_only_exempts_the_local_project():
    validate_report({"dependencies": [{"name": "requests", "vulns": []},
                                      {"name": "hermes-agent", "skip_reason": "local project"}]})
    for dependencies in ([], [{"name": "hermes-agent", "skip_reason": "local project"}],
                         [{}],
                         [{"name": "requests", "skip_reason": "unavailable"}],
                         [{"name": "requests", "vulns": []}, {"name": "unknown", "skip_reason": "unavailable"}],
                         [{"name": "requests", "vulns": [{"id": "advisory"}]}]):
        with pytest.raises(ValueError):
            validate_report({"dependencies": dependencies})


def test_source_verification_rejects_tampered_content_and_manifest(tmp_path):
    source = tmp_path / "app.py"
    source.write_text("original")
    raw = json.dumps(hashes(tmp_path)).encode()
    (tmp_path / MANIFEST).write_bytes(raw)
    digest = hashlib.sha256(raw).hexdigest()
    verify(tmp_path, digest)
    unexpected = tmp_path / "sitecustomize.py"
    unexpected.write_text("injected")
    with pytest.raises(ValueError, match="Unexpected source"):
        verify(tmp_path, digest)
    unexpected.unlink()
    source.write_text("modified")
    with pytest.raises(ValueError, match="content mismatch"):
        verify(tmp_path, digest)
    (tmp_path / MANIFEST).write_text("{}")
    with pytest.raises(ValueError, match="checksum mismatch"):
        verify(tmp_path, digest)


@pytest.mark.parametrize("mutation", ["edit", "add", "delete", "grants"])
def test_migration_integrity_rejects_unknown_bytes(tmp_path, mutation):
    for directory in ROOTS:
        target = tmp_path / directory
        target.mkdir(parents=True)
        (target / "001.sql").write_text("SELECT 1;")
    for name in GRANTS:
        target = tmp_path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("SELECT 1;")
    declaration = {"format": 1, "files": inventory(tmp_path)}
    assert verify_sql(tmp_path, declaration) == declaration["files"]
    migration = tmp_path / ROOTS[0] / "001.sql"
    if mutation == "edit":
        migration.write_text("DROP TABLE preserved;")
    elif mutation == "add":
        (migration.parent / "002.sql").write_text("ALTER TABLE preserved ADD x text;")
    elif mutation == "delete":
        migration.unlink()
    else:
        (tmp_path / GRANTS[0]).write_text("GRANT ALL ON SCHEMA public TO PUBLIC;")
    if mutation == "add":
        assert len(verify_sql(tmp_path, declaration)) == len(declaration["files"]) + 1
    else:
        with pytest.raises(ValueError, match="BLOCKED"):
            verify_sql(tmp_path, declaration)


def test_ci_docs_only_requires_a_known_nonempty_markdown_diff(tmp_path):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=tmp_path, text=True).strip()

    def commit():
        git("add", "-A")
        git("commit", "-m", "fixture")
        return git("rev-parse", "HEAD")

    git("init", "-q")
    git("config", "user.name", "CI Test")
    git("config", "user.email", "ci@example.invalid")
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "guide.md").write_text("Initial", encoding="utf-8")
    (tmp_path / "app.py").write_text("pass", encoding="utf-8")
    base = commit()
    event = {"before": base}
    pr = {"pull_request": {"base": {"sha": base}}}
    (tmp_path / "docs" / "guide.md").write_text("Updated", encoding="utf-8")
    (tmp_path / "docs" / "new.md").write_text("New", encoding="utf-8")
    doc_head = commit()
    assert docs_only("push", event, doc_head, tmp_path)
    assert docs_only("pull_request", pr, doc_head, tmp_path)
    assert not docs_only("workflow_dispatch", event, doc_head, tmp_path)
    assert not docs_only("push", event, base, tmp_path)
    assert not docs_only("push", {"before": "0" * 40}, doc_head, tmp_path)

    (tmp_path / "app.py").write_text("x = 1", encoding="utf-8")
    mixed = commit()
    assert not docs_only("push", event, mixed, tmp_path)
    assert not docs_only("push", {"before": mixed}, base, tmp_path)
    git("reset", "--hard", doc_head)
    (tmp_path / "app.py").rename(tmp_path / "docs" / "renamed.md")
    assert not docs_only("push", {"before": doc_head}, commit(), tmp_path)

    git("reset", "--hard", doc_head)
    (tmp_path / "docs" / "AGENTS.md").write_text("Instructions", encoding="utf-8")
    assert not docs_only("push", {"before": doc_head}, commit(), tmp_path)

    git("reset", "--hard", doc_head)
    (tmp_path / "docs" / "guide.md").unlink()
    assert docs_only("push", {"before": doc_head}, commit(), tmp_path)


def test_deployment_manifest_references_resolve():
    """Keep the deployment entry's desired state and scoped documents navigable."""
    root = Path(__file__).resolve().parents[2]
    state = json.loads((root / "deploy/gcp/deployment.state.json").read_text(encoding="utf-8"))

    def document(path, directory):
        target = (root / path).resolve()
        assert target.is_relative_to(root / directory), path
        assert target.suffix == ".md" and target.is_file(), path

    document(state["releaseNote"], "docs/deployment/releases")
    operations = {entry["id"]: entry for entry in state["operations"]}
    assert len(operations) == len(state["operations"])
    for operation in operations.values():
        document(operation["runbook"], "docs/deployment/operations")
        for key in ("appliesWhen", "probe", "phase", "completion"):
            assert operation[key].strip(), (operation["id"], key)
        assert set(operation["dependencies"]) <= operations.keys()
        assert operation["id"] not in operation["dependencies"]
    for feature in state["features"].values():
        if "operation" in feature:
            assert feature["operation"] in operations
    for resource in (*state["services"].values(), *state["jobs"].values()):
        assert resource["image"] in state["images"]
    for job in state["jobs"].values():
        assert job["executeOnImageUpdate"] is False
    document(state["verification"]["graphMemory"], "docs/deployment/smoke")
