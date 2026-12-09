#!/usr/bin/env python3
"""cl - CLI for your Render browser.
Setup:  export BROWSER_URL=https://your-app.onrender.com  BROWSER_KEY=your-secret
Usage:
  cl goto https://example.com
  cl debug                    # memory + last error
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
  cl solve-turnstile <sitekey> <url> [--no-inject]
  cl turnstile <sitekey> <url> [--no-inject]   # alias
"""
import sys, os, json, urllib.request, urllib.parse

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
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read()
            return data if raw else json.loads(data)
    except urllib.error.HTTPError as e:
        sys.exit(f"Error {e.code}: {e.read().decode()}")

a = sys.argv[1:]
if not a: sys.exit(__doc__)
c = a[0]
out = None

if c == "goto":
    out = call("POST", "/goto", {"url": a[1]})
elif c == "debug":
    out = call("GET", "/debug")
elif c == "elements":
    out = call("GET", "/elements")
elif c == "click":
    if a[1] == "--text":
        out = call("POST", "/click", {"text": a[2]})
    elif a[1] == "--xy":
        out = call("POST", "/click", {"x": int(a[2]), "y": int(a[3])})
    elif a[1].isdigit():
        out = call("POST", "/click", {"id": int(a[1])})
    else:
        out = call("POST", "/click", {"selector": a[1]})
elif c == "type":
    tgt = {"id": int(a[1])} if a[1].isdigit() else {"selector": a[1]}
    out = call("POST", "/type", {**tgt, "text": a[2], "submit": "--enter" in a})
elif c == "press":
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
    open(f, "wb").write(call("GET", "/screenshot" + ("?full=1" if "--full" in a else ""), raw=True))
    out = {"saved": f}
elif c == "ext":
    sub = a[1] if len(a) > 1 else "list"
    if sub == "list":
        out = call("GET", "/extensions")
    elif sub == "add":
        nm = os.path.basename(a[2]).rsplit(".", 1)[0]
        out = call("POST", "/extensions?name=" + urllib.parse.quote(nm), raw_body=open(a[2], "rb").read())
    elif sub == "remove":
        out = call("DELETE", "/extensions/" + a[2])
    else:
        sys.exit(__doc__)
elif c in ("solve-turnstile", "turnstile"):
    if len(a) < 3:
        sys.exit("Usage: cl solve-turnstile <sitekey> <url> [--no-inject]")
    sitekey = a[1]
    page_url = a[2]
    inject = "--no-inject" not in a
    out = call("POST", "/solve-turnstile", {
        "sitekey": sitekey,
        "url": page_url,
        "inject": inject
    })
else:
    sys.exit(__doc__)

print(json.dumps(out, indent=2, ensure_ascii=False))
