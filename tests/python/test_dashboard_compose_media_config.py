"""Compose profile wiring for the realtime decision studio bridge.

The Dashboard API container cannot reach loopback services in sibling
containers (or on the host), so the shipped Compose file must provide the
gateway URL and a host-gateway alias for the optional Valen service.
"""

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
COMPOSE = ROOT / "docker" / "docker-compose.yml"


def _compose() -> dict:
    return yaml.safe_load(COMPOSE.read_text(encoding="utf-8"))


def test_orchestrator_reaches_media_gateway_and_host_valen_service():
    services = _compose()["services"]
    orchestrator = services["orchestrator"]
    env = orchestrator["environment"]

    assert env["UC_MEDIA_GATEWAY_URL"].endswith(":-http://gateway:50052}")
    assert env["UC_MEDIA_DECISION_SERVICE_URL"].endswith(
        ":-http://host.docker.internal:8088}"
    )
    assert "host.docker.internal:host-gateway" in orchestrator["extra_hosts"]


def test_orchestrator_depends_on_media_gateway_for_studio_health():
    orchestrator = _compose()["services"]["orchestrator"]
    assert "gateway" in orchestrator["depends_on"]


def test_gateway_and_dashboard_share_capability_signing_credentials():
    services = _compose()["services"]
    gateway = services["gateway"]["environment"]
    orchestrator = services["orchestrator"]["environment"]
    for key in (
        "DASHBOARD_USERNAME",
        "DASHBOARD_PASSWORD",
        "DASHBOARD_SESSION_SECRET",
        "DASHBOARD_GATEWAY_TOKEN_TTL_SECONDS",
        "UC_AUTH_REVOCATION_DIR",
    ):
        assert gateway[key] == orchestrator[key], f"gateway/API mismatch for {key}"
    assert gateway["DASHBOARD_GATEWAY_TOKEN_TTL_SECONDS"].endswith(":-900}")
    # Service automation credentials remain accepted by the Gateway.
    assert "UC_DASHBOARD_TOKEN" in gateway

    gateway_only = yaml.safe_load(
        (ROOT / "docker" / "docker-compose.gateway.yml").read_text(encoding="utf-8")
    )["services"]["gateway"]["environment"]
    for key in (
        "DASHBOARD_USERNAME",
        "DASHBOARD_PASSWORD",
        "DASHBOARD_SESSION_SECRET",
        "DASHBOARD_GATEWAY_TOKEN_TTL_SECONDS",
        "UC_AUTH_REVOCATION_DIR",
    ):
        assert key in gateway_only


def test_gateway_and_dashboard_share_revocation_volume_and_worker_can_write_it():
    compose = _compose()
    services = compose["services"]
    gateway = services["gateway"]
    orchestrator = services["orchestrator"]
    expected = "uc_auth_revocations:/var/lib/ultimateagents/auth-revocations"
    assert gateway["environment"]["UC_AUTH_REVOCATION_DIR"] == (
        "/var/lib/ultimateagents/auth-revocations"
    )
    assert orchestrator["environment"]["UC_AUTH_REVOCATION_DIR"] == (
        "/var/lib/ultimateagents/auth-revocations"
    )
    assert any(expected in volume for volume in gateway["volumes"])
    assert any(expected in volume for volume in orchestrator["volumes"])
    assert "uc_auth_revocations" in compose["volumes"]

    gateway_only = yaml.safe_load(
        (ROOT / "docker" / "docker-compose.gateway.yml").read_text(encoding="utf-8")
    )
    assert any(expected in volume for volume in gateway_only["services"]["gateway"]["volumes"])
    assert "uc_auth_revocations" in gateway_only["volumes"]

    # The orchestrator entrypoint starts as root and drops to ucworker; the
    # freshly mounted named volume must be handed to that user for logout writes.
    dockerfile = (ROOT / "docker" / "Dockerfile").read_text(encoding="utf-8")
    assert "chown -R ucworker:ucworker /var/lib/ultimateagents/auth-revocations" in dockerfile
