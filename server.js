const express = require('express');
const { chromium } = require('playwright');

const app = express();
app.use(express.json());

const KEY = process.env.API_KEY;
const PORT = process.env.PORT || 3000;

// --- auth (everything except /health) ---
app.use((req, res, next) => {
  if (req.path === '/health') return res.send('ok');
  if (!KEY || req.headers.authorization !== `Bearer ${KEY}`)
    return res.status(401).json({ error: 'unauthorized' });
  next();
});

// --- extensions: uploaded at runtime as .crx, stored in /tmp (lost on restart) ---
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const EXT_DIR = '/tmp/extensions';
fs.mkdirSync(EXT_DIR, { recursive: true });

const listExts = () =>
  fs.readdirSync(EXT_DIR)
    .map(d => path.join(EXT_DIR, d))
    .filter(d => fs.existsSync(path.join(d, 'manifest.json')));

// .crx = small header + a normal zip. Find where the zip starts.
function crxToZipBuffer(buf) {
  if (buf.slice(0, 4).toString() === 'PK\x03\x04') return buf; // already a zip
  if (buf.slice(0, 4).toString() !== 'Cr24') throw new Error('not a .crx or .zip file');
  const ver = buf.readUInt32LE(4);
  if (ver === 3) return buf.slice(12 + buf.readUInt32LE(8));
  if (ver === 2) return buf.slice(16 + buf.readUInt32LE(8) + buf.readUInt32LE(12));
  throw new Error('unsupported crx version ' + ver);
}

// --- one shared browser + page (free tier = 512MB RAM) ---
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
      '--renderer-process-limit=1', '--js-flags=--max-old-space-size=200'
    ];
    const viewport = { width: 1280, height: 800 };
    try {
      if (exts.length) {
        // Extensions need the heavier "new headless" mode (uses more RAM)
        args.push(`--disable-extensions-except=${exts.join(',')}`,
                  `--load-extension=${exts.join(',')}`);
        ctx = await chromium.launchPersistentContext('/tmp/profile', {
          channel: 'chromium', headless: true, viewport, args
        });
        page = ctx.pages()[0] || await ctx.newPage();
      } else {
        // No extensions: light headless shell (much less memory)
        browser = await chromium.launch({ args });
        ctx = await browser.newContext({ viewport });
        page = await ctx.newPage();
      }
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

// Debug: memory use + last browser launch error
app.get('/debug', (req, res) => {
  const m = process.memoryUsage();
  res.json({
    rss_mb: Math.round(m.rss / 1048576),
    browser_running: !!ctx,
    extensions: listExts().map(p => path.basename(p)),
    last_launch_error: lastError
  });
});

// List installed extensions
app.get('/extensions', (req, res) => res.json(listExts().map(p => path.basename(p))));

// Install: POST raw .crx bytes to /extensions?name=myext  (Content-Type: application/octet-stream)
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
    await closeBrowser(); // browser restarts with the new extension on next request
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
  catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
};

const info = async (p) => ({ url: p.url(), title: await p.title() });

app.post('/goto', wrap(async (p, req, res) => {
  await p.goto(req.body.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  res.json(await info(p));
}));

// Click by: id (from /elements), selector, text, or x/y coordinates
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
  await p.fill(sel, text);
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

// List clickable/typeable elements with numeric ids -> the agent uses these ids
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

// ?full=1 for full-page screenshot
app.get('/screenshot', wrap(async (p, req, res) => {
  const buf = await p.screenshot({ fullPage: req.query.full === '1', type: 'png' });
  res.type('png').send(buf);
}));

// --- Turnstile solver via Cantarella ---
app.post('/solve-turnstile', wrap(async (p, req, res) => {
  const { sitekey, url, inject = true } = req.body;
  if (!sitekey || !url) {
    return res.status(400).json({ error: 'sitekey and url are required' });
  }

  const apiKey = process.env.WUWA_API_KEY || process.env.CANTARELLA_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'WUWA_API_KEY environment variable is not set' });
  }

  try {
    const solverRes = await fetch('https://cantarellasolver.me/task', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Wuwa-Api-Key': apiKey
      },
      body: JSON.stringify({
        mode: 'turnstile',
        sitekey,
        url
      })
    });

    const result = await solverRes.json();

    if (result.status !== 'completed' || !result.token) {
      return res.status(502).json({ error: 'Solver failed', details: result });
    }

    // Optionally inject the token into the current page
    if (inject) {
      await p.evaluate((token) => {
        const selectors = [
          'input[name="cf-turnstile-response"]',
          'input[name="g-recaptcha-response"]',
          'textarea[name="cf-turnstile-response"]',
          '#cf-turnstile-response'
        ];
        
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el) {
            el.value = token;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }

        if (typeof window.turnstileCallback === 'function') {
          window.turnstileCallback(token);
        }
        if (typeof window.cfCallback === 'function') {
          window.cfCallback(token);
        }
      }, result.token);
    }

    res.json({
      token: result.token,
      elapsed: result.elapsed,
      status: result.status,
      injected: !!inject
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}));

app.listen(PORT, () => console.log('browser-agent on', PORT));
process.on('SIGTERM', async () => { await closeBrowser(); process.exit(0); });
