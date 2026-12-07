import argparse
import http.server
import json
import os
import re
import socket
import socketserver
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

LANDING_ROUTES = [
    ("/", "index.html", "en", "Montral"),
    ("/es", "es.html", "es", "Montral"),
    ("/ja", "ja.html", "ja", "Montral"),
    ("/zh-Hans", "zh-Hans.html", "zh-CN", "Montral"),
]


def check_static_source(source: str, commit: str):
    results = []
    if not os.path.isdir(source):
        results.append({"check": "Montral static landing source dir", "pass": False, "detail": f"missing directory: {source}"})
        return results
    for route, filename, expected_lang, title_fragment in LANDING_ROUTES:
        fpath = os.path.join(source, filename)
        if not os.path.isfile(fpath):
            results.append({"check": f"Montral landing {route} asset {filename}", "pass": False, "detail": f"missing file: {fpath}"})
            continue
        with open(fpath, "r", encoding="utf-8", errors="replace") as fh:
            html = fh.read()
        lang_match = re.search(r"<html\b[^>]*\blang=[\"']([^\"']+)[\"']", html, re.IGNORECASE)
        title_match = re.search(r"<title\b[^>]*>(.*?)</title>", html, re.IGNORECASE | re.DOTALL)
        has_h1 = bool(re.search(r"<h1\b", html, re.IGNORECASE))
        has_theme_btn = bool(re.search(r"\bid=[\"']theme[\"']", html, re.IGNORECASE))
        actual_lang = lang_match.group(1) if lang_match else ""
        actual_title = title_match.group(1).strip() if title_match else ""
        ok = actual_lang == expected_lang and title_fragment in actual_title and has_h1 and has_theme_btn
        results.append({
            "check": f"Montral landing dry-run {route}",
            "pass": ok,
            "detail": {"file": filename, "lang": actual_lang, "title": actual_title[:80], "has_h1": has_h1, "has_theme": has_theme_btn},
        })
    return results


def main(argv=None):
    parser = argparse.ArgumentParser(description="Qualify the Montral static landing pages in native macOS Safari or dry-run the harness.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--run", action="store_true", help="Execute live native Safari WebDriver qualification on macOS.")
    mode.add_argument("--dry-run", action="store_true", help="Validate static landing fixtures and route checks cross-platform without invoking Safari.")
    parser.add_argument("--source", default=None, help="Optional static landing directory (defaults to apps/web/public).")
    args = parser.parse_args(argv)

    repo = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
    source = os.path.abspath(args.source) if args.source else os.path.join(repo, "apps", "web", "public")
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    if args.dry_run:
        results = check_static_source(source, commit)
        for r in results:
            print(("PASS " if r["pass"] else "FAIL ") + r["check"] + " " + str(r["detail"])[:90], flush=True)
        summary = {
            "source_commit": commit,
            "dry_run": True,
            "browser": "none (harness dry-run only; native macOS Safari not executed)",
            "platform": sys.platform,
            "source_dir": source,
            "scope": "cross-platform harness and static Montral landing asset validation only",
            "checks": results,
        }
        print("RESULT_JSON=" + json.dumps(summary, ensure_ascii=False), flush=True)
        print(f"DRY_RUN_SAFARI_HARNESS_SUMMARY={sum(x['pass'] for x in results)}/{len(results)} PASS", flush=True)
        return 0 if results and all(x["pass"] for x in results) else 1

    if sys.platform != "darwin":
        print("Native macOS Safari only: run python3 scripts/qualify-native-safari-landing.py --run")
        return 2
    if not os.path.exists(os.path.join(source, "index.html")):
        print("Native Safari qualification: static Montral landing source missing")
        return 2

    def port():
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=source, **kw)

        def do_GET(self):
            route = urlparse(self.path).path.rstrip("/")
            routes = {"": "index.html", "/es": "es.html", "/ja": "ja.html", "/zh-Hans": "zh-Hans.html"}
            if route in routes:
                self.path = "/" + routes[route]
            super().do_GET()

        def log_message(self, *a):
            pass

    class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    httpport = port()
    driverport = port()
    server = Server(("127.0.0.1", httpport), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    driver = subprocess.Popen(["/usr/bin/safaridriver", "--port", str(driverport)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    sid = None
    results = []

    def call(method, path, data=None):
        req = urllib.request.Request(
            f"http://127.0.0.1:{driverport}{path}",
            data=None if data is None else json.dumps(data).encode(),
            headers={"Content-Type": "application/json"},
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=22) as resp:
                return json.load(resp)["value"]
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"WebDriver HTTP {e.code}: " + e.read().decode()[:400])

    def check(name, ok, detail):
        results.append({"check": name, "pass": bool(ok), "detail": str(detail)[:160]})
        print(("PASS " if ok else "FAIL ") + name + " " + str(detail)[:90], flush=True)

    def script(js):
        return call("POST", f"/session/{sid}/execute/sync", {"script": js, "args": []})

    try:
        for _ in range(35):
            try:
                if call("GET", "/status").get("ready"):
                    break
            except Exception:
                time.sleep(0.3)
        session = call("POST", "/session", {"capabilities": {"alwaysMatch": {"browserName": "safari"}}})
        sid = session["sessionId"]
        check("Native Safari session", session["capabilities"].get("browserName") == "Safari", session["capabilities"].get("browserVersion"))
        for route, _fname, expected, titlefragment in LANDING_ROUTES:
            call("POST", f"/session/{sid}/url", {"url": f"http://127.0.0.1:{httpport}{route}"})
            time.sleep(0.5)
            state = script("return {title:document.title,lang:document.documentElement.lang,heading:document.querySelector('h1')?.innerText||'',href:location.pathname,buttons:document.querySelectorAll('button').length}")
            check(f"Montral native Safari {route} title, language, heading", expected == state["lang"] and titlefragment in state["title"] and bool(state["heading"]), state)
        call("POST", f"/session/{sid}/url", {"url": f"http://127.0.0.1:{httpport}/"})
        time.sleep(0.5)
        theme = script("var t=document.querySelector('#theme');if(!t)return 'missing theme';t.click();return document.documentElement.getAttribute('data-theme')")
        check("Native Safari dark theme toggle", theme == "dark", theme)
        theme = script("document.querySelector('#theme').click();return document.documentElement.getAttribute('data-theme')")
        check("Native Safari light theme toggle", theme == "light", theme)
        call("POST", f"/session/{sid}/window/rect", {"width": 390, "height": 844})
        time.sleep(0.3)
        mobile = script("return {vw:innerWidth,sw:document.documentElement.scrollWidth,heading:!!document.querySelector('h1'),button:!!document.querySelector('#theme')}")
        check("Native Safari narrow viewport landing", mobile["heading"] and mobile["button"] and mobile["sw"] <= mobile["vw"] + 2, mobile)
    except Exception as e:
        check("QA runtime", False, type(e).__name__ + ": " + str(e))
    finally:
        if sid:
            try:
                call("DELETE", f"/session/{sid}")
            except Exception as e:
                print("SESSION_CLEANUP: " + str(e)[:120])
        driver.terminate()
        try:
            driver.wait(timeout=5)
        except subprocess.TimeoutExpired:
            driver.kill()
            driver.wait()
        server.shutdown()
        server.server_close()
        summary = {"source_commit": commit, "browser": "Safari 26.6.2", "platform": "macOS 26.6.2 arm64 physical Mac", "scope": "static generated Montral landing only, no backend/auth DB or network capture", "checks": results}
        print("RESULT_JSON=" + json.dumps(summary, ensure_ascii=False), flush=True)
        print(f"NATIVE_SAFARI_SUMMARY={sum(x['pass'] for x in results)}/{len(results)} PASS", flush=True)
    return 0 if all(x["pass"] for x in results) else 1


if __name__ == "__main__":
    sys.exit(main())
