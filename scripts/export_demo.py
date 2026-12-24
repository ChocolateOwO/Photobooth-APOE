"""Write what a new, empty booth offers (frames, stickers, sizes, themes) as plain files.

The GitHub Pages demo has no server: its pages read these files instead (frontend/src/demo). The
data comes from a throw-away instance in a temp folder, never from a studio's own data.

    cd backend && python ../scripts/export_demo.py ../frontend/public/demo
"""

from __future__ import annotations

import json
import secrets
import sys
import tempfile
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from photobooth.container import Container
from photobooth.core.config import AppSettings
from photobooth.core.migrations import Migrator
from photobooth.main import KioskAppOptions, create_kiosk_app

ORIGIN = "http://127.0.0.1:18111"


def export(client: TestClient, headers: dict[str, str], out: Path) -> None:
    def data(path: str) -> Any:
        response = client.get(path)
        response.raise_for_status()
        return response.json()

    def save(path: str, name: str) -> None:
        response = client.get(path)
        response.raise_for_status()
        target = out / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(response.content)

    templates = data("/api/templates")
    themes = data("/api/admin/themes")
    # A light theme: the start screen's own logo is dark.
    look = next(p for p in themes["presets"] if p["id"] == "sunset_coral")
    made = client.post(
        "/api/admin/profiles",
        json={
            "name": "APOE Demo",
            "title": "Welcome",
            "allow_surprise_me": True,
            "theme": {"preset": look["id"], "source": "preset", "tokens": look["tokens"]},
        },
        headers=headers,
    )
    made.raise_for_status()
    profile = made.json()
    client.post(f"/api/admin/profiles/{profile['id']}/activate", headers=headers).raise_for_status()

    frames = data("/api/admin/frames")
    menu = data("/api/booth/frames")
    decorations = data("/api/booth/decorations")
    outputs = {t["key"]: t["outputs_per_session"] for t in templates}
    for frame in frames:
        frame_id = frame["id"]
        save(f"/api/admin/frames/{frame_id}/content", f"frames/{frame_id}.png")
        for n in range(1, outputs[frame["template_key"]] + 1):
            save(f"/api/admin/frames/{frame_id}/preview/{n}.jpg", f"previews/{frame_id}-{n}.jpg")
    for sticker in decorations["stickers"]:
        save(sticker["url"], f"stickers/{sticker['key']}.png")
    for template in templates:
        for kind in ("guide", "blank"):
            key = template["key"]
            save(f"/api/templates/{key}/{kind}.png", f"templates/{key}-{kind}.png")

    catalogue = {
        "templates": templates,
        "specs": {t["key"]: data(f"/api/templates/{t['key']}") for t in templates},
        "themes": themes,
        "decorations": decorations,
        "frames": frames,
        "menu": menu,
        "profile": data(f"/api/admin/profiles/{profile['id']}"),
        "policies": data("/api/admin/retention/policies"),
        "housekeeping": data("/api/admin/retention/housekeeping"),
        "version": data("/api/version"),
    }
    (out / "data.json").write_text(json.dumps(catalogue, ensure_ascii=False), encoding="utf-8")


def main(out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    # The database file may still be held for a moment on Windows when the folder goes.
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as root:
        settings = AppSettings(
            instance="sandbox",
            profile="test",
            instance_root=Path(root).resolve(),
            kiosk_host="127.0.0.1",
            kiosk_port=18111,
            delivery_host="127.0.0.1",
            delivery_port=18113,
        )
        Migrator(settings.db_path).upgrade("head")
        container = Container(settings)
        try:
            container.system_service.stamp_instance()
            container.restore_builtin_files()
            password = secrets.token_urlsafe(24)
            container.auth_service.set_password("admin", password)
            token, key = container.device_credentials.issue()
            app = create_kiosk_app(container.registry, KioskAppOptions())
            with TestClient(app, base_url=ORIGIN) as client:
                client.cookies.set(settings.device_cookie_name, token)
                headers = {"Origin": ORIGIN, "X-Photobooth-Device-Key": key}
                login = client.post(
                    "/api/admin/auth/login",
                    json={"username": "admin", "password": password},
                    headers=headers,
                )
                login.raise_for_status()
                headers["X-Photobooth-Admin-CSRF"] = login.json()["csrf_token"]
                export(client, headers, out)
        finally:
            container.close()


if __name__ == "__main__":
    main(Path(sys.argv[1]))
