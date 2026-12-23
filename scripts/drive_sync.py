#!/usr/bin/env python3
"""
Alpha Radar — Optional Google Drive Cross-AI Exchange Sync Helper.
Uses `gdrive` CLI when available. STRICTLY skips 13_Private_Raw_NoSync and private_only payloads.
Never embeds API keys or OAuth tokens in repo files.
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DRIVE_CFG_PATH = ROOT / "config" / "drive_folders.json"
INCOMING_DIR = ROOT / "inbox" / "incoming"


def gdrive_available() -> bool:
    if not shutil.which("gdrive"):
        return False
    p = subprocess.run(["gdrive", "auth", "status"], capture_output=True, text=True)
    return p.returncode == 0 and "Logged in" in p.stdout


def _gdrive_json(args: list[str]) -> list | dict:
    p = subprocess.run(["gdrive"] + args + ["--json"], capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.strip() or p.stdout.strip())
    return json.loads(p.stdout)


def pull_public_safe_from_drive(target_dir: Path = INCOMING_DIR) -> dict:
    """Downloads JSON files from public-safe Alpha Radar Drive subfolders into inbox/incoming/."""
    report = {"synced": False, "downloaded": [], "skipped_folders": [], "errors": []}
    if not gdrive_available():
        report["errors"].append("gdrive CLI 未登入或不可用，略過 Drive 同步（使用本機 inbox/incoming 繼續執行）")
        return report

    cfg = json.loads(DRIVE_CFG_PATH.read_text(encoding="utf-8"))
    roots = _gdrive_json(["readonly", "search", "--name-exact", cfg["root_folder_name"], "--type", "folder"])
    if not roots:
        report["errors"].append("Google Drive 找不到 Alpha Radar 資料夾")
        return report

    root_id = roots[0]["id"]
    children = _gdrive_json(["readonly", "ls", root_id])
    folder_map = {c["name"]: c["id"] for c in children if c.get("mimeType") == "application/vnd.google-apps.folder"}
    target_dir.mkdir(parents=True, exist_ok=True)

    for folder_name, meta in cfg["folders"].items():
        if not meta.get("sync_to_public", False) or "Private" in folder_name:
            report["skipped_folders"].append(folder_name)
            continue
        fid = folder_map.get(folder_name)
        if not fid:
            continue
        try:
            files = _gdrive_json(["readonly", "ls", fid, "--max", "50"])
            for f in files:
                name = f.get("name", "")
                if not name.endswith(".json"):
                    continue
                dest = target_dir / f"{folder_name}__{name}"
                p = subprocess.run(["gdrive", "readonly", "download", f["id"], "--out", str(dest)], capture_output=True, text=True)
                if p.returncode == 0:
                    report["downloaded"].append(str(dest.name))
        except Exception as exc:
            report["errors"].append(f"{folder_name}: {exc}")

    report["synced"] = True
    return report


if __name__ == "__main__":
    print(json.dumps(pull_public_safe_from_drive(), ensure_ascii=False, indent=2))
