const express = require('express');
const { chromium } = require('playwright');

const app = express();
app.use(express.json());

const KEY = process.env.API_KEY;
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------- solver cfg
const SOLVER = 'https://cantarellasolver.me/task';
// env first, hardcoded fallback so it works without Render env config
const WUWA = process.env.WUWA_API_KEY || process.env.CANTARELLA_API_KEY
  || '70b94888b8c78839fdeb592c33a4461d';

// hosts that always get an auto-solve attempt, even if detection is inconclusive
const AUTO_SOLVE_HOSTS = ['moon.com'];
const AUTO_CLEAR = process.env.AUTO_CLEAR !== '0';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CHALLENGE = /just a moment|attention required|checking your browser|verify you are human|enable javascript and cookies|cf-browser-verification|__cf_chl|cdn-cgi\/challenge-platform|ray id/i;

// --- auth (everything except /health) ---
app.use((req, res, next) => {
  if (req.path === '/health') return res.send('ok');
  if (!KEY || req.headers.authorization !== `Bearer ${KEY}`)
    return res.status(401).json({ error: 'unauthorized' });
  next();
});

// --- extensions ---
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const EXT_DIR = '/tmp/extensions';
fs.mkdirSync(EXT_DIR, { recursive: true });

const listExts = () =>
  fs.readdirSync(EXT_DIR)
    .map(d => path.join(EXT_DIR, d))
    .filter(d => fs.existsSync(path.join(d, 'manifest.json')));

function crxToZipBuffer(buf) {
  if (buf.slice(0, 4).toString() === 'PK\x03\x04') return buf;
  if (buf.slice(0, 4).toString() !== 'Cr24') throw new Error('not a .crx or .zip file');
  const ver = buf.readUInt32LE(4);
  if (ver === 3) return buf.slice(12 + buf.readUInt32LE(8));
  if (ver === 2) return buf.slice(16 + buf.readUInt32LE(8) + buf.readUInt32LE(12));
  throw new Error('unsupported crx version ' + ver);
}

// --- proxy ---
let proxyCfg = null;
let proxyRaw = null;

function parseProxy(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const asUrl = /^(https?|socks5):\/\/(?:([^:@/]+):([^@/]+)@)?([^:/]+):(\d+)\/?$/.exec(s);
  if (asUrl) {
    const [, scheme, user, pass, host, port] = asUrl;
    const cfg = { server: `${scheme}://${host}:${port}` };
    if (user) { cfg.username = user; cfg.password = pass; }
    return cfg;
  }
  const p = s.split(':');
  if (p.length === 4) {
    if (/^\d+$/.test(p[1])) return { server: `http://${p[0]}:${p[1]}`, username: p[2], password: p[3] };
    if (/^\d+$/.test(p[3])) return { server: `http://${p[2]}:${p[3]}`, username: p[0], password: p[1] };
  }
  throw new Error('unrecognized proxy format (use host:port:user:pass or http://user:pass@host:port)');
}

// --- browser ---
let browser, ctx, page, lastError = null;
async function closeBrowser() {
  if (ctx) await ctx.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  ctx = null; browser = null; page = null;
}

async function getPage() {
  if (!ctx || !page || page.isClosed()) {
    await closeBrowser();
    const exts = listExts();
    const args = [
      '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-zygote',
      '--disable-background-networking', '--disable-default-apps', '--mute-audio',
      '--renderer-process-limit=1', '--js-flags=--max-old-space-size=200',
      '--disable-blink-features=AutomationControlled'
    ];
    const viewport = { width: 1280, height: 800 };
    const launchOpts = proxyCfg ? { proxy: proxyCfg } : {};
    try {
      if (exts.length) {
        args.push(`--disable-extensions-except=${exts.join(',')}`,
                  `--load-extension=${exts.join(',')}`);
        ctx = await chromium.launchPersistentContext('/tmp/profile', {
          channel: 'chromium', headless: true, viewport, userAgent: UA, args, ...launchOpts
        });
        page = ctx.pages()[0] || await ctx.newPage();
      } else {
        browser = await chromium.launch({ args, ...launchOpts });
        ctx = await browser.newContext({ viewport, userAgent: UA });
        page = await ctx.newPage();
      }
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
      });
      page.setDefaultTimeout(20000);
      lastError = null;
    } catch (e) {
      lastError = e.message;
      console.error('LAUNCH FAILED:', e.message);
      await closeBrowser();
      throw e;
    }
  }
  return page;
}

// ------------------------------------------------------------ auto IUAM solve
function rootDomain(hostname) {
  return hostname.replace(/^www\./, '');
}

async function isChallenge(p, force = false) {
  try {
    if (/\/cdn-cgi\/(challenge-platform|l\/chk_)/.test(p.url())) return true;
    const probe = await p.evaluate(
      () => `${document.title} ${(document.body && document.body.innerText || '').slice(0, 1200)}`);
    if (CHALLENGE.test(probe)) return true;
    // force-flagged host with a suspiciously empty body = still loading a challenge
    if (force && probe.trim().length < 400) return true;
    return false;
  } catch { return false; }
}

async function solveIuam(p, url) {
  if (!WUWA) throw new Error('WUWA_API_KEY is not set');
  const userAgent = await p.evaluate(() => navigator.userAgent);
  const body = { mode: 'iuam', url, userAgent };
  if (proxyRaw) body.proxy = proxyRaw;

  const r = await fetch(SOLVER, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Wuwa-Api-Key': WUWA },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000)
  });
  const result = await r.json();
  if (result.status !== 'completed' || !result.token)
    throw new Error('solver failed: ' + JSON.stringify(result));
  return result;
}

async function applyClearance(hostname, token) {
  await ctx.addCookies([{
    name: 'cf_clearance',
    value: token,
    domain: '.' + rootDomain(hostname),
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'None'
  }]);
}

// load -> detect -> solve -> set cookie -> reload
async function navigate(p, url, tries = 2) {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  const force = AUTO_SOLVE_HOSTS.some(h => host === h || host.endsWith('.' + h));
  let solved = null;

  for (let i = 0; i < tries; i++) {
    await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

    if (!(await isChallenge(p, force))) return { cleared: true, attempts: i, solved };
    if (!AUTO_CLEAR) return { cleared: false, attempts: i, solved };

    solved = await solveIuam(p, url);
    await applyClearance(host, solved.token);
    await p.waitForTimeout(900);
  }

  return { cleared: !(await isChallenge(p, force)), attempts: tries, solved };
}

// ------------------------------------------------------------------- routes
app.get('/debug', (req, res) => {
  const m = process.memoryUsage();
  res.json({
    rss_mb: Math.round(m.rss / 1048576),
    browser_running: !!ctx,
    extensions: listExts().map(p => path.basename(p)),
    proxy: proxyCfg ? proxyCfg.server : null,
    auto_clear: AUTO_CLEAR,
    auto_solve_hosts: AUTO_SOLVE_HOSTS,
    solver_key_set: !!WUWA,
    last_launch_error: lastError
  });
});

// set an outbound proxy at runtime (relaunches the browser)
app.post('/proxy', async (req, res) => {
  try {
    const raw = req.body && req.body.proxy ? String(req.body.proxy) : null;
    const cfg = parseProxy(raw);
    const changed = JSON.stringify(cfg) !== JSON.stringify(proxyCfg);
    proxyCfg = cfg;
    proxyRaw = cfg ? raw : null;
    if (changed) await closeBrowser();
    res.json({ proxy: proxyCfg ? proxyCfg.server : null });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/proxy/reset', async (req, res) => {
  proxyCfg = null; proxyRaw = null;
  await closeBrowser();
  res.json({ proxy: null });
});

app.get('/extensions', (req, res) => res.json(listExts().map(p => path.basename(p))));

app.post('/extensions', express.raw({ type: '*/*', limit: '50mb' }), async (req, res) => {
  try {
    const name = String(req.query.name || 'ext').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'ext';
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new Error('empty upload');
    const dir = path.join(EXT_DIR, name);
    fs.rmSync(dir, { recursive: true, force: true });
    new AdmZip(crxToZipBuffer(req.body)).extractAllTo(dir, true);
    fs.rmSync(path.join(dir, '_metadata'), { recursive: true, force: true });
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error('no manifest.json inside the file');
    }
    await closeBrowser();
    res.json({ installed: name, extensions: listExts().map(p => path.basename(p)) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/extensions/:name', async (req, res) => {
  const name = req.params.name.replace(/[^a-zA-Z0-9_-]/g, '');
  fs.rmSync(path.join(EXT_DIR, name), { recursive: true, force: true });
  await closeBrowser();
  res.json({ removed: name, extensions: listExts().map(p => path.basename(p)) });
});

const wrap = (fn) => async (req, res) => {
  try { await fn(await getPage(), req, res); }
  catch (e) {
    console.error(e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
};

const info = async (p) => ({ url: p.url(), title: await p.title() });

// /goto: auto-solves Cloudflare interstitials (moon.com forced)
app.post('/goto', wrap(async (p, req, res) => {
  const url = String(req.body.url || '');
  let u;
  try { u = new URL(url); } catch { return res.status(400).json({ error: 'absolute url required' }); }
  if (!/^https?:$/.test(u.protocol)) return res.status(400).json({ error: 'http(s) only' });

  const r = await navigate(p, url);
  const blocked = await isChallenge(p, AUTO_SOLVE_HOSTS.some(h => u.hostname.endsWith(h)));
  res.json({ ...(await info(p)), cleared: r.cleared && !blocked, attempts: r.attempts });
}));

app.post('/click', wrap(async (p, req, res) => {
  const { id, selector, text, x, y } = req.body;
  if (id !== undefined) await p.click(`[data-agent-id="${id}"]`);
  else if (selector) await p.click(selector);
  else if (text) await p.getByText(text, { exact: false }).first().click();
  else if (x !== undefined && y !== undefined) await p.mouse.click(x, y);
  else return res.status(400).json({ error: 'give id, selector, text or x,y' });
  await p.waitForLoadState('domcontentloaded').catch(() => {});
  await p.waitForTimeout(500);
  res.json(await info(p));
}));

app.post('/type', wrap(async (p, req, res) => {
  const { id, selector, text, submit } = req.body;
  const sel = id !== undefined ? `[data-agent-id="${id}"]` : selector;
  if (!sel) return res.status(400).json({ error: 'give id or selector' });
  await p.fill(sel, String(text ?? ''));
  if (submit) await p.press(sel, 'Enter');
  await p.waitForTimeout(500);
  res.json(await info(p));
}));

app.post('/press', wrap(async (p, req, res) => {
  await p.keyboard.press(req.body.key);
  res.json(await info(p));
}));

app.post('/scroll', wrap(async (p, req, res) => {
  await p.mouse.wheel(0, req.body.dy ?? 600);
  await p.waitForTimeout(300);
  res.json(await info(p));
}));

app.post('/back', wrap(async (p, req, res) => {
  await p.goBack();
  res.json(await info(p));
}));

app.get('/elements', wrap(async (p, req, res) => {
  const items = await p.evaluate(() => {
    const out = [];
    let n = 0;
    document.querySelectorAll('a,button,input,textarea,select,[role=button],[onclick]').forEach(el => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      el.setAttribute('data-agent-id', n);
      out.push({
        id: n++, tag: el.tagName.toLowerCase(), type: el.type || undefined,
        text: (el.innerText || el.value || el.placeholder || el.ariaLabel || '').trim().slice(0, 80),
        href: el.href || undefined
      });
    });
    return out.slice(0, 200);
  });
  res.json(items);
}));

app.get('/text', wrap(async (p, req, res) => {
  const t = await p.evaluate(() => document.body.innerText);
  res.json({ ...(await info(p)), text: t.slice(0, 20000) });
}));

app.get('/screenshot', wrap(async (p, req, res) => {
  const buf = await p.screenshot({ fullPage: req.query.full === '1', type: 'png' });
  res.type('png').send(buf);
}));

// manual IUAM solve (kept) — pins the browser to the proxy the solver uses
app.post('/solve-iuam', async (req, res) => {
  const { url, proxy, apply = true } = req.body;
  if (!url) return res.status(400).json({ error: 'url is required' });
  let target;
  try { target = new URL(url); } catch { return res.status(400).json({ error: 'url is not a valid absolute URL' }); }
  if (!WUWA) return res.status(500).json({ error: 'WUWA_API_KEY is not set' });

  let newCfg;
  try { newCfg = parseProxy(proxy); } catch (e) { return res.status(400).json({ error: e.message }); }

  try {
    const changed = JSON.stringify(newCfg) !== JSON.stringify(proxyCfg);
    proxyCfg = newCfg;
    proxyRaw = newCfg ? String(proxy).trim() : null;
    if (changed) await closeBrowser();
    const p = await getPage();

    const result = await solveIuam(p, url);

    let cleared = null;
    if (apply) {
      await applyClearance(target.hostname, result.token);
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await p.waitForTimeout(1500);
      cleared = !(await isChallenge(p));
    }

    res.json({
      token: result.token, elapsed: result.elapsed, status: result.status, cleared,
      proxy: proxyCfg ? proxyCfg.server : null, url: p.url(),
      title: await p.title().catch(() => null)
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Turnstile solver (form-field token, IP-agnostic)
app.post('/solve-turnstile', wrap(async (p, req, res) => {
  const { sitekey, url, inject = true } = req.body;
  if (!sitekey || !url) return res.status(400).json({ error: 'sitekey and url are required' });
  if (!WUWA) return res.status(500).json({ error: 'WUWA_API_KEY is not set' });

  try {
    const solverRes = await fetch(SOLVER, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Wuwa-Api-Key': WUWA },
      body: JSON.stringify({ mode: 'turnstile', sitekey, url }),
      signal: AbortSignal.timeout(120000)
    });
    const result = await solverRes.json();
    if (result.status !== 'completed' || !result.token)
      return res.status(502).json({ error: 'Solver failed', details: result });

    if (inject) {
      await p.evaluate((token) => {
        for (const sel of ['input[name="cf-turnstile-response"]', 'input[name="g-recaptcha-response"]',
                           'textarea[name="cf-turnstile-response"]', '#cf-turnstile-response']) {
          const el = document.querySelector(sel);
          if (el) {
            el.value = token;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        if (typeof window.turnstileCallback === 'function') window.turnstileCallback(token);
        if (typeof window.cfCallback === 'function') window.cfCallback(token);
      }, result.token);
    }
    res.json({ token: result.token, elapsed: result.elapsed, status: result.status, injected: !!inject });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// boot with env proxy if provided
try {
  if (process.env.PROXY) { proxyRaw = process.env.PROXY.trim(); proxyCfg = parseProxy(proxyRaw); }
} catch (e) { console.error('bad PROXY env:', e.message); }

app.listen(PORT, () => console.log('browser-agent on', PORT));
process.on('SIGTERM', async () => { await closeBrowser(); process.exit(0); });
