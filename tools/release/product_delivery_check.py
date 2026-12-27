#!/usr/bin/env python3
"""Read-only product delivery evidence checker for Console/Gateway deployments."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "console"))
from app.release_identity import console_digest  # noqa: E402

OK_HTTP = {200, 204, 401, 403}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run_git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True,
        check=False, timeout=20,
    )
    if result.returncode:
        raise RuntimeError("git command unavailable or failed")
    return result.stdout.strip()


def rel(path: Path, root: Path) -> str:
    try:
        return path.resolve().relative_to(root.resolve()).as_posix()
    except (ValueError, OSError):
        return path.name


def check(name: str, status: str, detail: str) -> dict[str, str]:
    return {"name": name, "status": status, "detail": detail}


def file_tree(root: Path) -> dict[str, str]:
    if not root.is_dir():
        return {}
    return {
        p.relative_to(root).as_posix(): sha256(p)
        for p in sorted(root.rglob("*"))
        if p.is_file() and not p.is_symlink()
    }


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def legacy_absent(web: Path) -> bool:
    retired = ("arco", "app.js", "views", "ui", "api.js", "ws.js", "baoluo.css", "style.css")
    return web.is_dir() and all(not (web / name).exists() for name in retired)


def source_feature_checks(repo: Path, web_root: Path, build_root: Path) -> list[dict[str, str]]:
    checks: list[dict[str, str]] = []
    react = repo / "frontend-react" / "src"
    features = {
        "#75 model management React source": ["baoluo/platform-models.tsx", "baoluo/platform-models-policy.ts"],
        "#76 usage React source": ["baoluo/tenant-activity-panel.tsx", "baoluo/usage.tsx"],
        "storage UI and logic React source": ["baoluo/storage.tsx", "baoluo/storage-logic.ts"],
    }
    compiled_markers = {
        "#75 model management compiled into React": ["/api/baoluo/models/credit-rates", "/api/baoluo/models/usage", "weeklyCredits", "allowedEfforts"],
        "#76 usage compiled into React": ["/api/experience/policy", "/api/experience/flows/"],
        "storage UI compiled into React": ["/api/baoluo/storage/actions", "previews"],
    }
    bundle = ""
    if build_root.is_dir():
        for built_file in build_root.rglob("*.js"):
            if built_file.is_file() and not built_file.is_symlink():
                try:
                    bundle += built_file.read_bytes().decode("utf-8", "ignore") + "\n"
                except OSError:
                    pass
    for label, paths in features.items():
        missing = [p for p in paths if not (react / p).is_file()]
        checks.append(check(label, "FAIL" if missing else "PASS",
                            "missing " + ", ".join(missing) if missing else "expected React source files exist"))
    for label, markers in compiled_markers.items():
        source_present = any((react / p).is_file() for p in ("baoluo/platform-models.tsx", "baoluo/usage.tsx", "baoluo/storage-logic.ts"))
        status = "PASS" if all(marker in bundle for marker in markers) else ("FAIL" if build_root.exists() and source_present else "UNKNOWN")
        checks.append(check(label, status, "anchor text present in built React assets" if status == "PASS" else "anchor text absent from built assets" if status == "FAIL" else "React build unavailable"))
    index = web_root / "index.html"
    html = read_text(index)
    points_to_react = (html == read_text(build_root / "index.html") and "/static/arco/" not in html
                       and bool(re.search(r"src=[\"']/static/react/", html)))
    checks.append(check("Console root index selects React", "PASS" if points_to_react else ("FAIL" if index.exists() else "UNKNOWN"),
                        "root HTML references /static/react assets" if points_to_react else ("root HTML does not reference /static/react" if index.exists() else "root index unavailable")))
    checks.append(check("React-only source", "PASS" if legacy_absent(web_root) else "FAIL",
                        "Check for retired static files in source"))
    viewer = web_root / "release-viewer" / "index.html"
    checks.append(check("release-viewer retained", "PASS" if viewer.is_file() else ("FAIL" if web_root.exists() else "UNKNOWN"),
                        rel(viewer, repo) if viewer.is_file() else "index.html missing"))
    return checks


def remote_sha(remote: str, ref: str, repo: Path) -> str:
    # Do not echo the remote URL, which may embed credentials.
    result = subprocess.run(["git", "-C", str(repo), "ls-remote", "--exit-code", remote, ref],
                            capture_output=True, text=True, check=False, timeout=30)
    if result.returncode:
        raise RuntimeError("remote ref unavailable")
    rows = result.stdout.splitlines()
    if len(rows) != 1 or not re.fullmatch(r"[0-9a-fA-F]{40,64}\t.+", rows[0]):
        raise RuntimeError("remote ref did not resolve uniquely")
    return rows[0].split()[0].lower()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def http_status(url: str, timeout: float, headers: dict | None = None) -> tuple[int | None, bytes]:
    request = urllib.request.Request(url, method="GET", headers={"User-Agent": "product-delivery-check/1"})
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=timeout) as response:
            if headers is not None:
                headers["build"] = response.headers.get("X-Console-Build")
            return response.status, response.read(32 * 1024 * 1024)
    except urllib.error.HTTPError as exc:
        body = exc.read(2 * 1024 * 1024).decode("utf-8", "replace")
        return exc.code, body.encode("utf-8", "replace")
    except (urllib.error.URLError, TimeoutError, OSError):
        return None, b""


def parse_artifact(value: str) -> tuple[str, Path, Path]:
    # name=source=>target; path separators remain valid on Windows.
    if "=" not in value or "=>" not in value:
        raise argparse.ArgumentTypeError("artifact must be NAME=SOURCE=>TARGET")
    name, pair = value.split("=", 1)
    source, target = pair.split("=>", 1)
    if not name.strip() or not source.strip() or not target.strip():
        raise argparse.ArgumentTypeError("artifact must be NAME=SOURCE=>TARGET")
    return name.strip(), Path(source).expanduser(), Path(target).expanduser()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True, help="checked-out source repository")
    parser.add_argument("--expected-sha", required=True, help="required source commit SHA to verify against HEAD")
    parser.add_argument("--phase", choices=("staged", "running"), default="running",
                        help="staged checks files only and cannot certify running processes")
    parser.add_argument("--remote", help="optional configured Git remote name for an exact remote-ref lookup")
    parser.add_argument("--remote-ref", default="refs/heads/main")
    parser.add_argument("--web-root", type=Path, help="Console web root, default REPO/console/web")
    parser.add_argument("--build-root", type=Path, help="React build directory, default REPO/console/web/react")
    parser.add_argument("--target-root", type=Path, help="deployed Console static root, containing react/ and release-viewer/ without arco/")
    parser.add_argument("--base-url", help="optional already-running Console origin, e.g. http://127.0.0.1:8090")
    parser.add_argument("--api-path", action="append", default=[], help="required API path to probe, repeatable; 404 is FAIL")
    parser.add_argument("--http-asset", action="append", default=[], metavar="URL_PATH=LOCAL_FILE",
                        help="compare actual HTTP response bytes to a local build asset, repeatable")
    parser.add_argument("--http-expect", action="append", default=[], metavar="URL_PATH=NON_SECRET_TEXT",
                        help="require a non-secret marker in an HTTP response body, repeatable")
    parser.add_argument("--artifact", action="append", type=parse_artifact, default=[], metavar="NAME=SOURCE=>TARGET",
                        help="exact independent deployment artifact pair, repeatable (Gateway dist/bin.js, wrapper/config files)")
    parser.add_argument("--manifest", type=Path, help="write a JSON handoff manifest with paths and SHA-256 only")
    parser.add_argument("--timeout", type=float, default=5.0)
    args = parser.parse_args(argv)

    repo = args.repo.resolve()
    web_root = (args.web_root or repo / "console" / "web").resolve()
    build_root = (args.build_root or web_root / "react").resolve()
    checks: list[dict[str, str]] = []
    artifacts: list[dict[str, Any]] = []
    try:
        head = run_git(repo, "rev-parse", "HEAD").lower()
        clean = not run_git(repo, "status", "--porcelain")
        checks.append(check("checkout HEAD", "PASS" if not args.expected_sha or head == args.expected_sha.lower() else "FAIL",
                            head if not args.expected_sha or head == args.expected_sha.lower() else "does not match expected commit"))
        if not re.fullmatch(r"[0-9a-f]{40}", args.expected_sha):
            checks.append(check("expected SHA format", "FAIL", "expected a full 40-64 digit object id"))
        else:
            checks.append(check("checkout cleanliness", "PASS" if clean else "FAIL", "clean" if clean else "tracked or untracked changes present"))
        if args.remote:
            try:
                remote = remote_sha(args.remote, args.remote_ref, repo)
                expected_remote = (args.expected_sha or head).lower()
                checks.append(check("remote exact ref", "PASS" if remote == expected_remote else "FAIL",
                                    remote if remote == expected_remote else "remote ref differs from expected SHA/checkout HEAD"))
            except RuntimeError as exc:
                checks.append(check("remote exact ref", "UNKNOWN", str(exc)))
        else:
            checks.append(check("remote exact ref", "UNKNOWN", "no remote requested"))

        checks.extend(source_feature_checks(repo, web_root, build_root))
        workspace = read_text(repo / "frontend-react" / "src" / "baoluo" / "workspace.tsx")
        platform = read_text(repo / "frontend-react" / "src" / "baoluo" / "platform.tsx")
        checks.append(check("React storage route wired", "PASS" if "./storage" in workspace and "/baoluo/storage" in workspace else "FAIL",
                            "React workspace routes to storage page" if "./storage" in workspace and "/baoluo/storage" in workspace else "storage page source is not wired in React workspace"))
        checks.append(check("React model route wired", "PASS" if "platform-models" in platform else "FAIL",
                            "React platform imports model management" if "platform-models" in platform else "model management source is not wired in React platform"))
        built = file_tree(build_root)
        checks.append(check("React build tree", "PASS" if built else ("FAIL" if build_root.exists() else "UNKNOWN"),
                            f"{len(built)} files" if built else "build root missing or empty"))
        if args.target_root:
            target_root = args.target_root.resolve()
            target_react = target_root / "react"
            target = file_tree(target_react)
            missing = sorted(set(built) - set(target))
            extra = sorted(set(target) - set(built))
            changed = sorted(k for k in set(built) & set(target) if built[k] != target[k])
            same = bool(built) and not missing and not extra and not changed
            checks.append(check("deployed React file hashes", "PASS" if same else "FAIL",
                                f"identical ({len(built)} files)" if same else f"missing={len(missing)} changed={len(changed)} extra={len(extra)}"))
            for name in sorted(set(built) | set(target)):
                source_path = build_root / Path(name)
                target_path = target_react / Path(name)
                artifacts.append({"name": "react/" + name,
                                  "source": "react/" + name if name in built else None,
                                  "source_path": str(source_path) if name in built else None,
                                  "source_sha256": built.get(name),
                                  "target_path": str(target_path) if name in target else None,
                                  "target_sha256": target.get(name),
                                  "size": source_path.stat().st_size if name in built else None})
            deployed_vue_absent = legacy_absent(target_root) and legacy_absent(web_root)
            checks.append(check("deployed Vue absent", "PASS" if deployed_vue_absent else "FAIL",
                                "legacy Vue static directory is absent" if deployed_vue_absent else "legacy Vue static directory remains"))
            expected = file_tree(web_root / "release-viewer")
            okay = "index.html" in expected and expected == file_tree(target_root / "release-viewer")
            checks.append(check("deployed release-viewer", "PASS" if okay else "FAIL", "tree matches" if okay else "tree differs"))
            src_app = console_digest(repo / "console/app")
            dst_app = console_digest(target_root.parent / "app")
            checks.append(check("Console Python files", "PASS" if src_app == dst_app else "FAIL",
                                "application sources match" if src_app == dst_app else "application sources differ"))
            tindex = read_text(target_root / "index.html")
            root_react = "/static/react/" in tindex and tindex == read_text(build_root / "index.html")
            checks.append(check("deployed root selects React", "PASS" if root_react else "FAIL", "root HTML references React" if root_react else "root HTML does not reference React"))
            for label, path in (("Console static root", target_root / "index.html"),):
                if path.is_file():
                    artifacts.append({"name": label, "path": rel(path, target_root), "sha256": sha256(path), "size": path.stat().st_size})
        else:
            checks.append(check("deployed React file hashes", "UNKNOWN", "no deployed target root provided"))

        used_names = set()
        for name, source, target in args.artifact:
            if name in used_names:
                raise ValueError("duplicate artifact label")
            used_names.add(name)
            source, target = source.resolve(), target.resolve()
            if name == "gateway" and source != (repo / "gateway/dist/bin.js").resolve():
                raise ValueError("gateway must refer to this checkout's compiled entry")
            if not source.is_file() or not target.is_file():
                checks.append(check("artifact " + name, "FAIL", "source or target file missing"))
                continue
            source_hash, target_hash = sha256(source), sha256(target)
            checks.append(check("artifact " + name, "PASS" if source_hash == target_hash else "FAIL",
                                "source and target SHA-256 match" if source_hash == target_hash else "source and target SHA-256 differ"))
            artifacts.append({"name": name, "source": rel(source, repo), "source_path": str(source),
                              "source_sha256": source_hash, "target_path": str(target),
                              "target_sha256": target_hash, "size": source.stat().st_size})
        if "gateway" not in used_names:
            checks.append(check("independent gateway artifact", "UNKNOWN", "missing gateway pair"))

        if args.base_url:
            origin = args.base_url.rstrip("/")
            vue_absent = True
            vue_statuses = []
            for path in ("/vue", "/static/arco/", "/static/arco/index.html", "/static/app.js"):
                status, _ = http_status(origin + path, args.timeout)
                vue_statuses.append(status)
                vue_absent = vue_absent and status in (404, 410)
            checks.append(check("HTTP Vue absent", "PASS" if vue_absent else "FAIL",
                                "legacy entry and static path return 404 or 410" if vue_absent else f"legacy path statuses {vue_statuses}"))
            for label, path, marker in (("HTTP React root", "/", "/static/react/"),
                                        ("HTTP release-viewer", "/static/release-viewer/index.html", None)):
                headers = {}
                status, body = http_status(origin + path, args.timeout, headers)
                text_body = body.decode("utf-8", "replace")
                expected = {"/": build_root / "index.html",
                            "/static/release-viewer/index.html": web_root / "release-viewer/index.html"}[path]
                okay = (status == 200 and (marker is None or marker in text_body) and expected.is_file()
                        and hashlib.sha256(body).hexdigest() == sha256(expected))
                if path == "/":
                    running = headers.get("build") == console_digest(repo / "console/app")
                    checks.append(check("running Console application", "PASS" if running else "FAIL",
                                        "startup digest matches" if running else "old process or missing startup digest"))
                checks.append(check(label, "PASS" if okay else "FAIL", f"HTTP {status}" if status is not None else "unreachable"))
            for path in dict.fromkeys(["/api/experience/policy", *args.api_path]):
                status, _ = http_status(origin + (path if path.startswith("/") else "/" + path), args.timeout)
                okay = status in OK_HTTP
                checks.append(check("HTTP API " + path, "PASS" if okay else "FAIL",
                                    f"HTTP {status}" if status is not None else "unreachable"))
            entry_assets = re.findall(r'(?:src|href)=["\'](/static/react/assets/[a-zA-Z0-9_.-]+)["\']',
                                      read_text(build_root / "index.html"))
            if not entry_assets:
                checks.append(check("HTTP React assets", "FAIL", "entry assets not found"))
            for item in [*(f"{path}={build_root / path.removeprefix('/static/react/')}" for path in entry_assets), *args.http_asset]:
                if "=" not in item:
                    checks.append(check("HTTP asset " + item, "FAIL", "expected URL_PATH=LOCAL_FILE"))
                    continue
                url_path, local_path = item.split("=", 1)
                local = Path(local_path).expanduser().resolve()
                status, body = http_status(origin + (url_path if url_path.startswith("/") else "/" + url_path), args.timeout)
                okay = status == 200 and local.is_file() and hashlib.sha256(body).hexdigest() == sha256(local)
                checks.append(check("HTTP asset " + url_path, "PASS" if okay else "FAIL",
                                    "response bytes match local file SHA-256" if okay else f"HTTP {status}; response missing or SHA-256 differs"))
            for item in args.http_expect:
                if "=" not in item:
                    checks.append(check("HTTP response marker", "FAIL", "expected URL_PATH=NON_SECRET_TEXT"))
                    continue
                url_path, marker = item.split("=", 1)
                status, body = http_status(origin + (url_path if url_path.startswith("/") else "/" + url_path), args.timeout)
                okay = status == 200 and bool(marker) and marker.encode("utf-8") in body
                checks.append(check("HTTP response marker " + url_path, "PASS" if okay else "FAIL",
                                    f"HTTP {status}; marker {'present' if okay else 'absent'}" if status is not None else "unreachable"))
        elif args.phase == "running":
            checks.append(check("live HTTP routes and API", "UNKNOWN", "no base URL provided"))
    except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as exc:
        checks.append(check("checker execution", "FAIL", type(exc).__name__))

    report = {"schema": "product-delivery-evidence/v1", "phase": args.phase,
              "source": {"head": locals().get("head"), "expected": args.expected_sha},
              "checks": checks, "artifacts": artifacts,
              "summary": {s.lower(): sum(1 for item in checks if item["status"] == s) for s in ("PASS", "FAIL", "UNKNOWN")}}
    rendered = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    print(rendered, end="")
    if args.manifest:
        args.manifest.parent.mkdir(parents=True, exist_ok=True)
        args.manifest.write_text(rendered, encoding="utf-8")
    if any(item["status"] == "FAIL" for item in checks):
        return 1
    return 2 if any(item["status"] == "UNKNOWN" for item in checks) else 0


if __name__ == "__main__":
    sys.exit(main())
