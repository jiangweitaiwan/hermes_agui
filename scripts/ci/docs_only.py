"""Conservatively detect documentation-only changes for the GitHub CI lane."""
import json
import os
import subprocess
from pathlib import Path, PurePosixPath


def docs_only(event_name: str, event: dict, head: str, cwd: Path | None = None) -> bool:
    if event_name == "push":
        base = event.get("before")
    elif event_name == "pull_request":
        base = event.get("pull_request", {}).get("base", {}).get("sha")
    else:
        return False
    if not base or not head:
        return False
    # New branches, force pushes, missing commits, and ambiguous history fall
    # back to the full gate. The PR checkout is GitHub's merge result.
    try:
        subprocess.run(["git", "merge-base", "--is-ancestor", base, head],
                       cwd=cwd, check=True, capture_output=True)
        records = subprocess.check_output(
            ["git", "diff", "--raw", "-z", "--no-renames", base, head, "--"],
            cwd=cwd,
        ).split(b"\0")
    except (OSError, subprocess.SubprocessError):
        return False
    if records[-1] != b"":
        return False
    records.pop()
    if not records or len(records) % 2:
        return False
    for meta, path in zip(records[::2], records[1::2]):
        # Normal Markdown only; mode changes, symlinks, and submodules are not
        # documentation. Disabling rename detection checks both paths.
        fields = meta.split()
        if (len(fields) != 5 or fields[0] not in (b":000000", b":100644")
                or fields[1] not in (b"000000", b"100644")
                or fields[4] not in (b"A", b"M", b"D")):
            return False
        try:
            file = PurePosixPath(path.decode("utf-8"))
        except UnicodeDecodeError:
            return False
        if file.name == "AGENTS.md" or not (
            file.suffix == ".md" and file.parts[0] == "docs"
            or str(file) in {"README.md", "CONTRIBUTING.md"}
        ):
            return False
    return True


def main() -> None:
    try:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
        result = docs_only(os.environ["GITHUB_EVENT_NAME"], event, os.environ["GITHUB_SHA"])
    except (KeyError, OSError, ValueError, AttributeError, TypeError):
        result = False
    value = str(result).lower()
    print(f"Documentation only: {value}")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
        output.write(f"docs_only={value}\n")


if __name__ == "__main__":
    main()
