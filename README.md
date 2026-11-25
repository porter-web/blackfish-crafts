# Blackfish Crafts website

Plain HTML site for Blackfish Crafts LLC, hosted on Cloudflare Workers.

## What's in here

- `public/` — the website itself. `index.html` is the home page; images go in `public/images/`.
- `src/worker.js` — handles the "Request a quote" form and emails each request.
- `wrangler.jsonc` — Cloudflare settings: the project name, the email addresses the form uses.

## How updates go live

Cloudflare is connected to this repository. Every change pushed to the `main`
branch is deployed automatically; nothing else needs to be done.

## One-time setup in Cloudflare

1. Workers & Pages → Create → Import a repository → choose `porter-web/blackfish-crafts`.
   Leave the build command empty; the deploy command is `npx wrangler deploy`.
2. Settings → Domains & Routes → add the site's domain.
3. Email: set the site's domain up for Email Sending, and verify the address in
   `QUOTE_TO` as a destination address. Then fill in `QUOTE_TO` and `QUOTE_FROM`
   in `wrangler.jsonc`.
