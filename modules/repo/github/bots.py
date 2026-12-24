# Creates, installs and deletes the GitHub Apps of a fence in a Chrome that is signed in to GitHub as an organization owner.
# GitHub has no API for this. Runs inside browser-harness. `fence bots` sets FENCE_JOB:
#   { action, target, fence (path of the command), owner, repo, roles: { role: permissions }, apps: { role: { id, slug, key } } }
import base64, http.server, json, os, secrets, subprocess, tempfile, threading, time, urllib.error, urllib.request

job = json.loads(os.environ["FENCE_JOB"])
org, repo = job["owner"], job["repo"]

def api(method, path, token=None):
    req = urllib.request.Request("https://api.github.com" + path, method=method, headers={"accept": "application/vnd.github+json", "user-agent": "fence"})
    if token: req.add_header("authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=30) as res: return json.loads(res.read() or b"null")
    except urllib.error.HTTPError as e:
        if e.code in (401, 404): return None
        raise SystemExit(f"GitHub {method} {path}: {e.code} {e.read()[:300]}")

def jwt(app):
    b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
    now = int(time.time())
    text = b64(b'{"alg":"RS256","typ":"JWT"}') + "." + b64(json.dumps({"iat": now - 60, "exp": now + 300, "iss": str(app["id"])}).encode())
    with tempfile.NamedTemporaryFile() as key: # readable by this user only, and removed at once
        key.write(app["key"].encode()); key.flush()
        return text + "." + b64(subprocess.run(["openssl", "dgst", "-sha256", "-sign", key.name], input=text.encode(), capture_output=True, check=True).stdout)

def page_ready(done, what, seconds=30):
    """Waits for a condition. GitHub may ask for the password again: then the person does that in the visible tab."""
    end, asked = time.time() + seconds, False
    while time.time() < end:
        if js(done): return
        if not asked and js("!!document.querySelector('#sudo_password, form[action*=\"/sessions/sudo\"], form[action=\"/session\"]')"):
            print("GitHub asks for your password or second factor. Confirm it in Chrome.", flush=True)
            activate_tab(current_tab()); asked, end = True, time.time() + 300
        time.sleep(0.5)
    raise SystemExit(f"GitHub did not show {what}. Page: {page_info()['url']}")

def check_account():
    goto_url(f"https://github.com/organizations/{org}/settings/apps"); wait_for_load(); time.sleep(1)
    user = js("document.querySelector('meta[name=user-login]')?.content")
    if not user: raise SystemExit("Chrome is not signed in to GitHub. Sign in as an owner of the organization, and run this again.")
    if js("document.title.startsWith('Page not found')"): raise SystemExit(f"Chrome uses the GitHub account {user}, which cannot manage the Apps of {org}. Switch to an owner, and run this again.")

def click(selector):
    js(f"document.querySelector({json.dumps(selector)}).click()")

def create(role, permissions):
    got = {}
    class Reply(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            got.update(p.split("=", 1) for p in self.path.partition("?")[2].split("&") if "=" in p)
            self.send_response(200); self.end_headers(); self.wfile.write(b"The App exists. fence continues.")
        def log_message(self, *a): pass
    # Threads, because Chrome may open an idle connection first, and that would block the real request.
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Reply)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    state = secrets.token_hex(16)
    manifest = {"name": f"{repo} {role}"[:34], "url": f"https://github.com/{org}/{repo}", "public": False,
                "redirect_url": f"http://127.0.0.1:{server.server_port}/done", "default_permissions": {"metadata": "read", **permissions}}
    goto_url(f"https://github.com/organizations/{org}/settings/apps"); wait_for_load()
    page_ready("!!document.querySelector('a[href$=\"/settings/apps/new\"]')", "the list of Apps")
    js("(()=>{const f=document.createElement('form');f.method='post';f.action=%s;const i=document.createElement('input');i.type='hidden';i.name='manifest';i.value=%s;f.append(i);document.body.append(f);f.submit()})()"
       % (json.dumps(f"/organizations/{org}/settings/apps/new?state={state}"), json.dumps(json.dumps(manifest))))
    page_ready("!!document.querySelector('input[name=commit]:not([disabled])')", "the button that creates the App")
    click("input[name=commit]")
    end = time.time() + 60
    while "code" not in got and time.time() < end: time.sleep(0.3)
    server.shutdown()
    if got.get("state") != state: raise SystemExit(f"GitHub did not create the App {manifest['name']}. Page: {page_info()['url']} {js('document.querySelector(\".flash-error, .error\")?.innerText')}")
    made = api("POST", f"/app-manifests/{got['code']}/conversions")
    app = {"id": made["id"], "slug": made["slug"], "user": api("GET", f"/users/{made['slug']}%5Bbot%5D")["id"], "key": made["pem"]}
    # GitHub shows the key only once, so it goes to the state before anything else happens.
    subprocess.run([job["fence"], "secret", job["target"], "--json"], input=json.dumps({"GITHUB_APP_" + role.upper().replace("-", "_"): json.dumps(app)}), text=True, check=True, stdout=subprocess.DEVNULL)
    print(f"{role}: created {app['slug']}, key stored in the state", flush=True)
    return app

def access(app):
    """The repos that an App can reach: None if it is not installed, "all", or a list of names."""
    token = jwt(app)
    found = [i for i in api("GET", "/app/installations", token) or [] if i["account"]["login"].lower() == org.lower()]
    if not found: return None
    if found[0]["repository_selection"] != "selected": return "all"
    short = api("POST", f"/app/installations/{found[0]['id']}/access_tokens", token)["token"]
    return [r["full_name"] for r in api("GET", "/installation/repositories?per_page=100", short)["repositories"]]

def install(app):
    repo_id = subprocess.run(["gh", "api", f"repos/{org}/{repo}", "-q", ".id"], capture_output=True, text=True, check=True).stdout.strip()
    org_id = api("GET", f"/orgs/{org}")["id"]
    box = ".js-apps-install-select-repositories-container"
    goto_url(f"https://github.com/apps/{app['slug']}/installations/new/permissions?target_id={org_id}&target_type=Organization"); wait_for_load()
    page_ready("!!document.querySelector('#install_target_selected')", "the choice of repos")
    click("#install_target_selected")
    page_ready(f"document.querySelector('{box} summary')?.offsetParent != null", "the list of repos")
    click(f"{box} summary")
    page_ready(f"document.querySelector('{box} input[type=text]')?.offsetParent != null", "the search field")
    js(f"document.querySelector('{box} input[type=text]').focus()")
    cdp("Input.insertText", text=repo)
    page_ready(f"!!document.querySelector('{box} button[value=\"{repo_id}\"]')", f"the repo {repo}")
    click(f"{box} button[value=\"{repo_id}\"]")
    page_ready("document.querySelector('#install_target_selected').checked && !!document.querySelector('.js-integrations-install-form-submit:not([disabled])')", "the button that installs the App")
    click(".js-integrations-install-form-submit")
    page_ready("!location.pathname.includes('/installations/new')", "the installed App", 60)

def ensure(role, permissions):
    app = job["apps"].get(role)
    if app and not api("GET", "/app", jwt(app)): app = None # deleted by hand
    app = app or create(role, permissions)
    if access(app) is None: install(app)
    seen, want = access(app), f"{org}/{repo}"
    # Never continue with an App that reaches more than its own repo.
    if seen != [want]: raise SystemExit(f"{role}: {app['slug']} must reach only {want}, but it reaches {seen}. Correct it in the settings of the organization.")
    print(f"{role}: {app['slug']} is installed on {want} only", flush=True)

def delete(role):
    app = job["apps"].get(role)
    found = app and api("GET", "/app", jwt(app))
    if not found: return print(f"{role}: no App", flush=True)
    path = f"/organizations/{org}/settings/apps/{found['slug']}"
    form = f"form[action=\"{path}\"]:has(#confirm-delete-app)" # the same page has a form that transfers the App
    goto_url(f"https://github.com{path}/advanced"); wait_for_load()
    page_ready(f"!!document.querySelector({json.dumps(form)})", "the form that deletes the App")
    js("document.getElementById(document.querySelector(%s).closest('dialog').id).showModal()" % json.dumps(form))
    js(f"document.querySelector({json.dumps(form)}).querySelector('#confirm-delete-app').focus()")
    cdp("Input.insertText", text=found["name"])
    page_ready(f"!!document.querySelector({json.dumps(form + ' button[type=submit]:not([disabled])')})", "the button that deletes the App")
    click(form + " button[type=submit]")
    end = time.time() + 60
    while api("GET", "/app", jwt(app)):
        if time.time() > end: raise SystemExit(f"{role}: GitHub did not delete {found['slug']}")
        time.sleep(2)
    print(f"{role}: deleted {found['slug']}", flush=True)

if __name__ == "__main__" or "FENCE_LIB" not in os.environ:
    new_tab("about:blank")
    try:
        check_account()
        for role, permissions in job["roles"].items():
            if job["action"] == "delete": delete(role)
            else: ensure(role, permissions)
    finally:
        cdp("Target.closeTarget", targetId=current_tab()["targetId"] if isinstance(current_tab(), dict) else current_tab())
