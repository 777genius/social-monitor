"""A modified executable recovery dependency must invalidate the source closure."""
from pathlib import Path

import pytest

from x_collector.canonical_graph_compiler import date_window_builder
from x_collector.canonical_sdk_builders import SourcePinMismatch


@pytest.mark.parametrize("name", [
    "session_identity_verifier.py", "sqlite_verified_session_repository.py",
    "verified_session_provisioning.py", "session_refresh.py",
    "account_limit_profiles.py", "adaptive_account_limits.py",
])
def test_modified_recovery_dependency_is_refused_before_planning(monkeypatch, name):
    read = Path.read_bytes
    def changed(path):
        content = read(path)
        if path.name == name and path.parent.name == "x_collector":
            return content + b"\n# TEST_ONLY_UNREVIEWED_DEPENDENCY\n"
        return content
    monkeypatch.setattr(Path, "read_bytes", changed)
    with pytest.raises(SourcePinMismatch):
        date_window_builder()
