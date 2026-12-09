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
        // Common ways Turnstile stores the token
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

        // Try calling common callback names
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
