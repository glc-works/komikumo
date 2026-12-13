# Personal MSync CORS Relay (Cloudflare Worker)

Deploy this tiny Cloudflare Worker on your **own free Cloudflare account** (100,000 requests/day free tier) so **MSync Web PWA** (`https://msync-app.glcode.id/`) can fetch Portable Plugin catalogs, chapters, and `Referer`-protected page images in Safari/Chrome without CORS errors.

> Desktop Tauri and Android `mihon-sync` make native HTTP requests and do **not** need a CORS relay.

## 2-Minute Deploy

```bash
cd deploy/cors-relay
npx wrangler login
npx wrangler secret put RELAY_SECRET   # enter any random passphrase
npx wrangler deploy
```

Wrangler will print your personal Worker URL, e.g. `https://msync-cors-relay.<your-subdomain>.workers.dev`.

## Connect in MSync Web PWA

1. Open **Browse → Online → Server Setup**.
2. Under **Browser CORS Relay (Optional)**:
   - Paste your Worker URL (`https://msync-cors-relay.<your-subdomain>.workers.dev`).
   - Paste the `RELAY_SECRET` you configured above.
   - Check **Enable Browser CORS Relay** and click **Save & Test Relay**.
3. Your Portable Plugins and chapter pages will now stream seamlessly through your own private relay!

## Security Built-In
- **SSRF guard**: HTTPS-only; blocks `localhost`, RFC1918 private networks, cloud metadata IPs (`169.254.169.254`), and re-validates every redirect hop.
- **Private access**: constant-time Bearer token check against `RELAY_SECRET`.
- **Origin pinning**: defaults `ALLOWED_ORIGINS` to `https://msync-app.glcode.id`.
