#!/usr/bin/env python3
"""cl - CLI for your Render browser.
Setup:  export BROWSER_URL=https://your-app.onrender.com  BROWSER_KEY=your-secret
Usage:
  cl goto https://example.com
  cl debug                    # memory + last error + active proxy
  cl elements                 # list clickable things with ids
  cl click 5                  # click by id
  cl click --text "Sign in"   # click by visible text
  cl click --xy 400 300
  cl type 3 "hello" [--enter]
  cl press Enter
  cl scroll [dy]
  cl back
  cl text                     # page text
  cl shot [file.png] [--full] # screenshot -> file (default shot.png)
  cl ext add file.crx        # upload + install an extension (.crx or .zip)
  cl ext list
  cl ext remove name
  cl solve-iuam <url> [proxy] [--no-apply]  # cf_clearance; proxy pins the IP
  cl proxy reset              # drop the proxy, relaunch on host IP
  cl solve-turnstile <sitekey> <url> [--no-inject]
  cl turnstile <sitekey> <url> [--no-inject]   # alias
"""
import sys, os, json, urllib.request, urllib.parse, urllib.error

URL = os.environ.get("BROWSER_URL", "").rstrip("/")
KEY = os.environ.get("BROWSER_KEY", "")
if not URL or not KEY:
    sys.exit("Set BROWSER_URL and BROWSER_KEY")


def call(method, path, body=None, raw=False, raw_body=None):
    if raw_body is not None:
        data, ctype = raw_body, "application/octet-stream"
    else:
        data, ctype = (json.dumps(body).encode() if body is not None else None), "application/json"
    req = urllib.request.Request(
        URL + path, method=method, data=data,
        headers={"Authorization": f"Bearer {KEY}", "Content-Type": ctype})
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            data = r.read()
            return data if raw else json.loads(data)
    except urllib.error.HTTPError as e:
        sys.exit(f"Error {e.code}: {e.read().decode()}")
    except urllib.error.URLError as e:
        sys.exit(f"Connection failed: {e.reason}")


def need(n, usage):
    """Exit with usage if fewer than n positional args were supplied."""
    if len(a) < n:
        sys.exit(f"Usage: {usage}")


a = sys.argv[1:]
if not a: sys.exit(__doc__)
c = a[0]
out = None

if c == "goto":
    need(2, "cl goto <url>")
    out = call("POST", "/goto", {"url": a[1]})
elif c == "debug":
    out = call("GET", "/debug")
elif c == "elements":
    out = call("GET", "/elements")
elif c == "click":
    need(2, "cl click <id> | cl click --text <text> | cl click --xy <x> <y>")
    if a[1] == "--text":
        need(3, "cl click --text <text>")
        out = call("POST", "/click", {"text": a[2]})
    elif a[1] == "--xy":
        need(4, "cl click --xy <x> <y>")
        out = call("POST", "/click", {"x": int(a[2]), "y": int(a[3])})
    elif a[1].isdigit():
        out = call("POST", "/click", {"id": int(a[1])})
    else:
        out = call("POST", "/click", {"selector": a[1]})
elif c == "type":
    need(3, 'cl type <id|selector> "text" [--enter]')
    tgt = {"id": int(a[1])} if a[1].isdigit() else {"selector": a[1]}
    out = call("POST", "/type", {**tgt, "text": a[2], "submit": "--enter" in a})
elif c == "press":
    need(2, "cl press <key>")
    out = call("POST", "/press", {"key": a[1]})
elif c == "scroll":
    out = call("POST", "/scroll", {"dy": int(a[1]) if len(a) > 1 else 600})
elif c == "back":
    out = call("POST", "/back", {})
elif c == "text":
    out = call("GET", "/text")
elif c == "shot":
    files = [x for x in a[1:] if not x.startswith("--")]
    f = files[0] if files else "shot.png"
    data = call("GET", "/screenshot" + ("?full=1" if "--full" in a else ""), raw=True)
    with open(f, "wb") as fh:
        fh.write(data)
    out = {"saved": f}
elif c == "ext":
    sub = a[1] if len(a) > 1 else "list"
    if sub == "list":
        out = call("GET", "/extensions")
    elif sub == "add":
        need(3, "cl ext add <file.crx>")
        nm = os.path.basename(a[2]).rsplit(".", 1)[0]
        with open(a[2], "rb") as fh:
            out = call("POST", "/extensions?name=" + urllib.parse.quote(nm), raw_body=fh.read())
    elif sub == "remove":
        need(3, "cl ext remove <name>")
        out = call("DELETE", "/extensions/" + urllib.parse.quote(a[2]))
    else:
        sys.exit(__doc__)
elif c == "proxy":
    sub = a[1] if len(a) > 1 else ""
    if sub != "reset":
        sys.exit("Usage: cl proxy reset")
    out = call("POST", "/proxy/reset", {})
elif c == "solve-iuam":
    need(2, "cl solve-iuam <url> [proxy] [--no-apply]")
    body = {"url": a[1], "apply": "--no-apply" not in a}
    extra = [x for x in a[2:] if not x.startswith("--")]
    if extra:
        body["proxy"] = extra[0]
    out = call("POST", "/solve-iuam", body)
elif c in ("solve-turnstile", "turnstile"):
    need(3, "cl solve-turnstile <sitekey> <url> [--no-inject]")
    out = call("POST", "/solve-turnstile", {
        "sitekey": a[1],
        "url": a[2],
        "inject": "--no-inject" not in a,
    })
else:
    sys.exit(__doc__)

print(json.dumps(out, indent=2, ensure_ascii=False))
