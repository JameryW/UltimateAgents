"""Tests for the dashboard's realtime decision bridge."""

from __future__ import annotations

import base64
import json
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from starlette.requests import Request
from ultimate_agents.dashboard import realtime_api
from ultimate_agents.dashboard.app import DashboardApp
from ultimate_agents.dashboard.realtime_api import (
    MAX_DECIDE_BODY_BYTES,
    PayloadTooLargeError,
    _read_bounded_body,
    build_overview,
    decision_base_url,
    fetch_sessions,
    gateway_base_url,
    mount_realtime_router,
    proxy_decision,
    router,
    validate_decide_payload,
)

# Real 8x8 images; structural validation deliberately rejects signature-only
# fixtures because those can never be decoded by the decision service.
PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGPUyNvHgA0wYRUdtBIA"
    "DXkBZOfQxo4AAAAASUVORK5CYII="
)
JPEG_B64 = (
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYn"
    "KSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo"
    "KCgoKCgoKCj/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUF"
    "BAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVW"
    "V1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi"
    "4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAEC"
    "AxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVm"
    "Z2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq"
    "8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDl6KKK+7Pjz//Z"
)
WEBP_B64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvB8ABAAdQt6LUt/+BiOh/AAA="
PNG = base64.b64decode(PNG_B64)
DECISION = {
    "decision_id": "dec-1",
    "model": "valen-cua-preview-v2",
    "action": "click",
    "intent": "new_instruction",
    "confidence": 0.98,
    "pixel": {"x": 111, "y": 223},
    "target": {"bbox": [0.03, 0.27, 0.14, 0.34], "point": [0.08, 0.3], "confidence": 0.59},
    "fallback_reason": None,
    "latency_ms": 712.5,
    "commands": [
        {"type": "computer.move", "x": {"absolute": 111}, "y": {"absolute": 223}},
        {"type": "computer.click", "button": "left"},
    ],
}


class _Recorder:
    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return httpx.Response(200, json={})


def test_service_base_urls_use_environment_and_trim_endpoint() -> None:
    assert gateway_base_url({}) == "http://localhost:50052"
    assert gateway_base_url({"UC_MEDIA_GATEWAY_URL": "http://gw:50052/"}) == "http://gw:50052"
    assert decision_base_url({}) == "http://127.0.0.1:8088"
    assert (
        decision_base_url({"UC_MEDIA_DECISION_URL": "http://model:9000/v1/decide"})
        == "http://model:9000"
    )
    assert (
        decision_base_url(
            {
                "UC_MEDIA_DECISION_SERVICE_URL": "http://direct:8088/",
                "UC_MEDIA_DECISION_URL": "http://ignored:8088/v1/decide",
            }
        )
        == "http://direct:8088"
    )


def test_validate_decide_payload_accepts_png_raw_and_data_url() -> None:
    payload, error = validate_decide_payload(
        {"instruction": "  Click Appearance  ", "image_base64": PNG_B64}
    )
    assert error is None
    assert payload == {
        "instruction": "Click Appearance",
        "image_base64": PNG_B64,
        "mime_type": "image/png",
    }
    data_url = f"data:image/png;base64,{PNG_B64}"
    payload, error = validate_decide_payload({"instruction": "click", "image_base64": data_url})
    assert error is None and payload is not None
    assert payload["image_base64"] == PNG_B64

    payload, error = validate_decide_payload({"instruction": "click", "image_base64": JPEG_B64})
    assert error is None and payload is not None and payload["mime_type"] == "image/jpeg"

    payload, error = validate_decide_payload({"instruction": "click", "image_base64": WEBP_B64})
    assert error is None and payload is not None and payload["mime_type"] == "image/webp"


@pytest.mark.parametrize(
    ("body", "code"),
    [
        ("not-an-object", "invalid_request"),
        ({"instruction": " ", "image_base64": PNG_B64}, "invalid_instruction"),
        ({"instruction": "x" * 2049, "image_base64": PNG_B64}, "instruction_too_long"),
        ({"instruction": "click", "image_base64": ""}, "missing_image"),
        ({"instruction": "click", "image_base64": "!!!"}, "invalid_image"),
        ({"instruction": "click", "image_base64": "data:image/png;base64"}, "invalid_image"),
        (
            {"instruction": "click", "image_base64": base64.b64encode(b"GIF89a").decode("ascii")},
            "unsupported_image",
        ),
    ],
)
def test_validate_decide_payload_rejects_invalid_requests(body: Any, code: str) -> None:
    payload, error = validate_decide_payload(body)
    assert payload is None
    assert error is not None
    status, actual_code, _message = error
    assert status in (400, 413)
    assert actual_code == code


def test_validate_decide_payload_enforces_image_size_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(realtime_api, "MAX_IMAGE_BYTES", 4)
    payload, error = validate_decide_payload({"instruction": "click", "image_base64": PNG_B64})
    assert payload is None
    assert error is not None
    assert error[0] == 413
    assert error[1] == "image_too_large"


def test_validate_decide_payload_rejects_corrupt_images(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("PIL")
    for raw in (b"\x89PNG\r\n\x1a\n" + b"payload", PNG[:-12]):
        payload, error = validate_decide_payload(
            {"instruction": "click", "image_base64": base64.b64encode(raw).decode("ascii")}
        )
        assert payload is None and error is not None
        assert error[0] == 400 and error[1] == "invalid_image"


def test_validate_decide_payload_enforces_dimension_and_pixel_caps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pytest.importorskip("PIL")
    monkeypatch.setattr(realtime_api, "MAX_IMAGE_PIXELS", 32)
    payload, error = validate_decide_payload({"instruction": "click", "image_base64": PNG_B64})
    assert payload is None and error is not None
    assert error[0] == 413 and error[1] == "image_too_large"

    monkeypatch.setattr(realtime_api, "MAX_IMAGE_PIXELS", 40_000_000)
    monkeypatch.setattr(realtime_api, "MAX_IMAGE_DIMENSION", 4)
    payload, error = validate_decide_payload({"instruction": "click", "image_base64": PNG_B64})
    assert payload is None and error is not None
    assert error[0] == 413 and error[1] == "image_too_large"


def test_structural_image_validation_does_not_decode_pixels(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    image_module = pytest.importorskip("PIL.Image")
    fixtures = (
        ("image/png", PNG_B64),
        ("image/jpeg", JPEG_B64),
        ("image/webp", WEBP_B64),
    )
    for mime, encoded in fixtures:
        assert realtime_api._validate_image_structure(base64.b64decode(encoded), mime) is None

    def fail_on_pixel_decode(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("structural validation must not materialize RGB pixels")

    monkeypatch.setattr(image_module.Image, "load", fail_on_pixel_decode)
    for mime, encoded in fixtures:
        assert realtime_api._validate_image_structure(base64.b64decode(encoded), mime) is None


@pytest.mark.asyncio
async def test_bounded_body_rejects_declared_oversize_before_reading() -> None:
    async def receive() -> dict[str, Any]:
        raise AssertionError("declared oversize must be rejected before reading the body")

    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/dashboard/api/realtime/decide",
            "headers": [(b"content-length", str(MAX_DECIDE_BODY_BYTES + 1).encode("ascii"))],
        },
        receive,
    )
    with pytest.raises(PayloadTooLargeError):
        await _read_bounded_body(request, MAX_DECIDE_BODY_BYTES)


@pytest.mark.asyncio
async def test_bounded_body_rejects_actual_chunked_oversize() -> None:
    chunks = [b"a" * 4, b"b" * 4]

    async def receive() -> dict[str, Any]:
        return {
            "type": "http.request",
            "body": chunks.pop(0),
            "more_body": bool(chunks),
        }

    request = Request(
        {"type": "http", "method": "POST", "path": "/decide", "headers": []},
        receive,
    )
    with pytest.raises(PayloadTooLargeError):
        await _read_bounded_body(request, 5)


@pytest.mark.asyncio
async def test_bounded_body_accepts_within_limit() -> None:
    chunks = [b"abc", b"def"]

    async def receive() -> dict[str, Any]:
        return {
            "type": "http.request",
            "body": chunks.pop(0),
            "more_body": bool(chunks),
        }

    request = Request(
        {"type": "http", "method": "POST", "path": "/decide", "headers": []},
        receive,
    )
    assert await _read_bounded_body(request, 6) == b"abcdef"


def test_decide_endpoint_returns_413_for_oversize_body() -> None:
    with TestClient(_studio_app()) as client:
        response = client.post(
            "/dashboard/api/realtime/decide",
            content=b"x" * (MAX_DECIDE_BODY_BYTES + 1),
            headers={"content-type": "application/json"},
        )
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "payload_too_large"


@pytest.mark.asyncio
async def test_build_overview_reports_live_services_and_degrades_honestly() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/realtime/health":
            return httpx.Response(
                200,
                json={"status": "ok", "transport": "webrtc", "sessions": 2, "max_sessions": 64},
            )
        if request.url.path == "/health":
            return httpx.Response(
                200,
                json={
                    "status": "ok",
                    "loaded": True,
                    "model": "valen-cua-preview-v2",
                    "device": "cuda:0",
                    "gpu": "RTX 4060",
                    "quantization": "4bit",
                    "vram_allocated_gib": 3.096,
                    "max_image_edge": 1024,
                    "load_seconds": 33.6,
                },
            )
        raise AssertionError(f"unexpected path {request.url.path}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        overview = await build_overview(client, "http://gw:50052", "http://model:8088")
    assert overview["gateway"]["reachable"] is True
    assert overview["gateway"]["sessions"] == 2
    assert overview["decision"]["reachable"] is True
    assert overview["decision"]["model"] == "valen-cua-preview-v2"
    assert overview["decision"]["vram_allocated_gib"] == 3.096
    assert overview["decision"]["max_image_edge"] == 1024
    assert "checked_at" in overview


@pytest.mark.asyncio
async def test_build_overview_marks_unreachable_services_without_raising() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/realtime/health":
            raise httpx.ConnectError("refused", request=request)
        return httpx.Response(503, json={"error": "loading"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        overview = await build_overview(client, "http://127.0.0.1:50052", "http://127.0.0.1:8088")
    assert overview["gateway"]["reachable"] is False
    assert overview["gateway"]["error"] == "connection refused"
    assert overview["decision"]["reachable"] is False
    assert overview["decision"]["error"] == "HTTP 503"


@pytest.mark.asyncio
async def test_build_overview_forwards_model_load_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/realtime/health":
            return httpx.Response(200, json={"status": "ok", "sessions": 0, "max_sessions": 64})
        assert request.url.path == "/health"
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "loaded": False,
                "model": "valen-cua-preview-v2",
                "load_error": "CUDA out of memory while loading weights",
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        overview = await build_overview(client, "http://gw:50052", "http://model:8088")
    assert overview["decision"]["reachable"] is True
    assert overview["decision"]["loaded"] is False
    assert overview["decision"]["load_error"] == "CUDA out of memory while loading weights"


@pytest.mark.asyncio
async def test_fetch_sessions_normalizes_rows_and_reports_auth_error() -> None:
    gateway_payload = {
        "sessions": [
            {
                "id": "sess-1",
                "state": "active",
                "connection_state": "connected",
                "instruction_version": 2,
                "pending_results": 1,
                "safety_active": False,
                "age_ms": 4200,
                "stats": {"commands_issued": 3, "frames_received": 12},
                "media": {"audio_packets_in": 50, "video_packets_in": 9, "data_messages_in": 4},
                "unexpected": "ignored",
            },
            {"id": 5},
        ]
    }

    def ok_handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("authorization") == "Bearer token"
        return httpx.Response(200, json=gateway_payload)

    async with httpx.AsyncClient(transport=httpx.MockTransport(ok_handler)) as client:
        sessions, error = await fetch_sessions(client, "http://gw:50052", "Bearer token")
    assert error is None and sessions is not None
    assert len(sessions) == 1
    assert sessions[0]["id"] == "sess-1"
    assert sessions[0]["stats"]["commands_issued"] == 3
    assert sessions[0]["media"]["video_packets_in"] == 9
    assert "unexpected" not in sessions[0]

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(401, json={"error": "Unauthorized"})
        )
    ) as client:
        sessions, error = await fetch_sessions(client, "http://gw:50052", None)
    assert sessions is None and error == "gateway_unauthorized"


@pytest.mark.asyncio
async def test_proxy_decision_forwards_only_instruction_and_frame() -> None:
    seen: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/decide"
        seen.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json=DECISION)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        status, result = await proxy_decision(
            client,
            "http://model:8088",
            {"instruction": "Click Appearance", "image_base64": PNG_B64, "mime_type": "image/png"},
            30.0,
        )
    assert status == 200
    assert result["action"] == "click"
    assert seen == [
        {
            "session_id": "dashboard-studio",
            "instruction": "Click Appearance",
            "frame": {"image_base64": PNG_B64},
        }
    ]


@pytest.mark.asyncio
async def test_proxy_decision_maps_timeouts_and_upstream_errors() -> None:
    def timeout_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(timeout_handler)) as client:
        status, result = await proxy_decision(
            client,
            "http://model:8088",
            {"instruction": "click", "image_base64": PNG_B64, "mime_type": "image/png"},
            0.01,
        )
    assert status == 504 and result["error"]["code"] == "decision_timeout"

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(
                500, json={"error": {"code": "inference_failed", "message": "CUDA out of memory"}}
            )
        )
    ) as client:
        status, result = await proxy_decision(
            client,
            "http://model:8088",
            {"instruction": "click", "image_base64": PNG_B64, "mime_type": "image/png"},
            2.0,
        )
    assert status == 502
    assert result["error"]["code"] == "decision_failed"
    assert "CUDA out of memory" in result["error"]["message"]

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(
                429, json={"error": {"code": "inference_busy", "message": "queue full"}}
            )
        )
    ) as client:
        status, result = await proxy_decision(
            client,
            "http://model:8088",
            {"instruction": "click", "image_base64": PNG_B64, "mime_type": "image/png"},
            2.0,
        )
    assert status == 429
    assert result["error"] == {"code": "decision_busy", "message": "queue full"}

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(
                400, json={"error": {"code": "invalid_request", "message": "not a decodable image"}}
            )
        )
    ) as client:
        status, result = await proxy_decision(
            client,
            "http://model:8088",
            {"instruction": "click", "image_base64": PNG_B64, "mime_type": "image/png"},
            2.0,
        )
    assert status == 400
    assert result["error"]["code"] == "invalid_decision_request"
    assert result["error"]["message"] == "not a decodable image"


def _studio_app(auth_check: Any = None) -> FastAPI:
    app = FastAPI()
    app.include_router(router)
    app.state.dashboard_auth_check = auth_check
    app.state.realtime_gateway_url = "http://gw:50052"
    app.state.realtime_decision_url = "http://model:8088"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/realtime/health":
            return httpx.Response(
                200,
                json={"status": "ok", "transport": "webrtc", "sessions": 0, "max_sessions": 64},
            )
        if request.url.path == "/health":
            return httpx.Response(
                200,
                json={
                    "status": "ok",
                    "loaded": True,
                    "model": "valen-cua-preview-v2",
                    "quantization": "4bit",
                },
            )
        if request.url.path == "/realtime/sessions":
            return httpx.Response(200, json={"sessions": []})
        if request.url.path == "/v1/decide":
            return httpx.Response(200, json=DECISION)
        raise AssertionError(request.url.path)

    app.state.realtime_http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return app


def test_studio_routes_return_projections_and_validate_requests() -> None:
    with TestClient(_studio_app()) as client:
        overview = client.get("/dashboard/api/realtime/overview")
        assert overview.status_code == 200
        assert overview.json()["decision"]["model"] == "valen-cua-preview-v2"
        sessions = client.get("/dashboard/api/realtime/sessions")
        assert sessions.status_code == 200
        assert sessions.json() == {"sessions": []}
        decision = client.post(
            "/dashboard/api/realtime/decide",
            json={"instruction": "Click Appearance", "image_base64": PNG_B64},
        )
        assert decision.status_code == 200
        assert decision.json()["action"] == "click"
        bad = client.post(
            "/dashboard/api/realtime/decide",
            json={"instruction": "click", "image_base64": "not-base64"},
        )
        assert bad.status_code == 400
        assert bad.json()["error"]["code"] == "invalid_image"


def test_studio_routes_use_dashboard_auth_check() -> None:
    modes: list[bool] = []

    def deny(request: Any, *, mutating: bool = False) -> JSONResponse:
        modes.append(mutating)
        return JSONResponse({"error": "Unauthorized"}, status_code=401)

    with TestClient(_studio_app(auth_check=deny)) as client:
        for method, path in (
            ("get", "/dashboard/api/realtime/overview"),
            ("get", "/dashboard/api/realtime/sessions"),
            ("post", "/dashboard/api/realtime/decide"),
        ):
            kwargs = (
                {"json": {"instruction": "click", "image_base64": PNG_B64}}
                if method == "post"
                else {}
            )
            response = getattr(client, method)(path, **kwargs)
            assert response.status_code == 401, path
    assert modes == [False, False, True]


def test_decide_fails_closed_without_dashboard_secret() -> None:
    class _AuthState:
        _dashboard_password = None
        _allow_open_mutations = False

        @staticmethod
        def _is_direct_loopback(request: Any) -> bool:
            return True

    state = _AuthState()

    def real_check(request: Any, *, mutating: bool = False) -> JSONResponse | None:
        return DashboardApp._check_auth(state, request, mutating=mutating)

    with TestClient(_studio_app(auth_check=real_check)) as client:
        assert client.get("/dashboard/api/realtime/overview").status_code == 200
        response = client.post(
            "/dashboard/api/realtime/decide",
            json={"instruction": "click", "image_base64": PNG_B64},
        )
    assert response.status_code == 503
    assert response.json()["error"] == "Dashboard auth is not configured"


def test_mounting_keeps_flat_route_paths() -> None:
    app = FastAPI()
    mount_realtime_router(app)
    paths = {route.path for route in app.routes if hasattr(route, "path")}
    assert "/dashboard/api/realtime/overview" in paths
    assert "/dashboard/api/realtime/sessions" in paths
    assert "/dashboard/api/realtime/decide" in paths


@pytest.mark.asyncio
async def test_sessions_proxy_uses_service_gateway_bearer_not_browser_token(monkeypatch) -> None:
    seen_headers: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(request.headers.get("authorization"))
        return httpx.Response(200, json={"sessions": []})

    async def call(authorization: str) -> httpx.Response:
        app = FastAPI()
        app.include_router(router)
        app.state.realtime_gateway_url = "http://gw:50052"
        app.state.realtime_decision_url = "http://model:8088"
        app.state.realtime_http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://dashboard.test"
        ) as client:
            return await client.get(
                "/dashboard/api/realtime/sessions",
                headers={"Authorization": authorization},
            )

    monkeypatch.setenv("UC_DASHBOARD_TOKEN", "gateway-service-secret")
    monkeypatch.delenv("UC_WORKER_TOKEN", raising=False)
    response = await call("Bearer ucs1.browser-session.signature")
    assert response.status_code == 200
    assert seen_headers[-1] == "Bearer gateway-service-secret"

    # An open gateway receives no Authorization header, and the browser's
    # Dashboard session token is never leaked to the Gateway in its place.
    monkeypatch.delenv("UC_DASHBOARD_TOKEN", raising=False)
    response = await call("Bearer ucs1.browser-session.signature")
    assert response.status_code == 200
    assert seen_headers[-1] is None
