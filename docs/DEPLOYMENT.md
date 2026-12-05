# Deploying Atomic

Atomic is a folder of static files (HTML, CSS, JavaScript modules). There is no build step and no server code, so any static host can serve it. All data stays in each visitor's own browser; deploying a copy does not share anyone's data.

## Option A: Vercel (recommended)

The repository already contains what Vercel needs:
- `vercel.json` sends security headers with every page: the same Content-Security-Policy as `index.html`, plus a rule that stops other sites from embedding Atomic in a frame, no referrer, and no camera, microphone or location access.
- `.vercelignore` keeps `tests/`, `docs/`, `.github/`, `_bmad-output/` and `README.md` out of the published site.

Steps:
1. On vercel.com, choose **Add New > Project** and import the GitHub repository.
2. **Framework Preset:** Other. **Build Command:** leave empty. **Output Directory:** leave as the project root. **Install Command:** leave as is (there are no dependencies).
3. Press **Deploy**. The production address looks like `https://<project>.vercel.app`; a custom domain can be added under **Settings > Domains**.

Every push to `main` updates the production site. Vercel also builds a preview for each branch and pull request.

### Turning on Atomic AI (the ready-to-use chat)

Atomic AI is a small Vercel Function (`api/chat.js`) that holds your Google Gemini API key on the server, so visitors get AI replies with no setup. It is the default in Chat.

1. **Get a key:** go to Google AI Studio (aistudio.google.com), sign in, and choose **Get API key > Create API key**. Copy it.
2. **Add it to Vercel:** project > **Settings > Environment Variables**. Add `GEMINI_API_KEY` with the key as its value, for the **Production** environment (and Preview if you want it there too). Save.
3. **Redeploy:** **Deployments**, open the latest one, **⋯ > Redeploy**. Environment variables only apply to new deployments.
4. **Check:** open `https://<project>.vercel.app/api/chat?check=1` in the browser. It makes one tiny test call and shows either `"ok":true` with the model that answered, or the exact problem. Then send a message in Chat.

**Privacy and the free tier (please read).** On Gemini's free tier, Google may use the content it receives to improve its products, and people at Google may read it. On the paid tier it does not. For reviewers' journal and habit data, enabling billing is recommended on the Google Cloud project behind your key (in AI Studio, **Set up billing**), then adding the environment variable `GEMINI_PAID` = `true` so the app tells visitors the accurate version. At these caps the cost is small: each reply is a short prompt and a reply under about 400 tokens on `gemini-2.5-flash`. Check current prices on Google's pricing page. If you stay on the free tier, leave `GEMINI_PAID` unset: the app then warns visitors in Me > AI.

**Daily caps:** 30 messages per visitor and 500 in total per day (UTC). Visitors are counted by a salted hash of their IP address, never the address itself. Without a store, each Vercel server instance counts on its own, so the caps are approximate. For exact caps, connect a free **Upstash Redis** store from the Vercel Marketplace (project > **Storage > Create Database > Upstash**); Vercel adds its `KV_REST_API_URL` and `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_*`) variables, which the function picks up after a redeploy. `/api/chat` then reports `"exactLimits":true`. Change the caps in `api/_chat-core.js` (`LIMITS`).

**Optional variables:**

| Variable | Purpose |
|---|---|
| `GEMINI_MODEL` | Model to try first. Default `gemini-2.5-flash-lite`; if a model is retired, the function moves on to the default and then to `gemini-flash-latest` (Google's alias for the current Flash model). |
| `GEMINI_PAID` | `true` when the key's project has billing on; changes the privacy note. |
| `RATE_SALT` | Any long random text, used to hash visitor IPs. Defaults to part of the key. |
| `ALLOWED_ORIGINS` | Extra sites allowed to call the function, comma separated (for example a custom domain while testing). Requests from the site itself are always allowed. |

**Cost control:** in Google Cloud you can also set a budget alert, so you hear about spending before it grows.

**If Chat says Atomic AI is not working**, open `/api/chat?check=1` first. Then:

| What it says | What to do |
|---|---|
| `GEMINI_API_KEY is not set` | Add the variable for **Production**, then redeploy. |
| `Google rejected the site's API key` (`upstream_auth`) | Copy the key again from AI Studio (no spaces before or after), replace the variable, redeploy. Check that the key's Google Cloud project has the Generative Language API enabled. |
| `model ... no longer available` (`upstream_model`) | Google retired the model. Set `GEMINI_MODEL` to a current one (Google's models page lists them), or remove the variable to use the defaults, then redeploy. |
| `usage limit` (`upstream_quota`) | Google's own limit for your key. Wait, or enable billing for higher limits. |

For Google's full error text, open the project in Vercel, go to **Logs**, and filter for `atomic-ai`. The key itself is never logged.

**Locally:** `python3 -m http.server` cannot run the function, so Chat shows "Atomic AI only runs on the deployed site". To test it on your computer, install the Vercel CLI and run `vercel dev` in the project folder (it reads the environment variables after `vercel env pull`).

For a review round:
- **Reviewer guide:** `guide.html` is served at `/guide.html` (for example `https://atomic-lemon-two.vercel.app/guide.html`). It explains the app, how to start, privacy, and what feedback to send. Share it alongside the app link.
- **Share the production address only.** Preview addresses are usually behind a Vercel login (Settings > Deployment Protection), and each address keeps its own separate data, so a reviewer moving between addresses would see an empty app.
- **Leave Vercel Analytics and Speed Insights off.** They add tracking scripts, which the PRD rules out (no tracking), and the security policy would block them.
- **Plan:** the free Hobby plan is for personal, non-commercial projects. A commercial launch needs the Pro plan.
- **Check the headers** after the first deploy:

  ```bash
  curl -sI https://<project>.vercel.app/ | grep -i content-security-policy
  ```

## Option A2: GitHub Pages (free)

The repository is already on GitHub, so this takes about two minutes.

1. On GitHub, open the repository and go to **Settings > Pages**.
2. Under **Build and deployment**, set **Source** to **Deploy from a branch**.
3. Pick the branch **main** and the folder **/ (root)**, then press **Save**.
4. Wait a minute or two. The page shows the address, in the form `https://<your-username>.github.io/<repository-name>/`. Open it.

Every push to `main` redeploys automatically within a minute or two. If a change does not show up, reload the page with the cache bypassed (Ctrl+Shift+R, or Cmd+Shift+R on a Mac).

Notes:
- **The site is public.** Anyone with the address can open the app (they get their own empty copy; they cannot see your data). On GitHub's free plan, Pages needs a public repository, and the repository's files (including `docs/`, `tests/` and the planning documents) are public too. Folders starting with an underscore, such as `_bmad-output`, are not served as web pages, but they are still readable in the repository.
- **Custom domain (optional):** Settings > Pages > Custom domain, then add the DNS record GitHub shows. Tick **Enforce HTTPS**.

## Option B: Netlify or Cloudflare Pages

(These do not read `vercel.json`; the security policy still applies through the tag in `index.html`, but the extra headers do not.)

Both work with the same settings:
- **Build command:** none (leave empty).
- **Publish directory:** the repository root (`/` or `.`).

Connect the GitHub repository in their dashboard, or drag the folder onto Netlify's "Deploy manually" area for a one-off upload.

## After deploying: check these

1. Open the site and add a habit. Reload: it should still be there.
2. Open Journal and write a few lines: the ruled lines should appear.
3. Open the browser console (F12). There should be no red errors.
4. If you use Chat with a cloud provider, send one message to confirm the key works.

## Moving your data to the deployed site

Data belongs to the address the app is opened from, so `http://localhost:8000` and your deployed site each have their own data.

1. On the old address: **Me > Data & privacy > Download backup**.
2. On the new address: **Me > Data & privacy > Restore from backup**, and choose the file.

If passphrase protection is on, the JSON backup is not encrypted: store it somewhere safe or use **Export encrypted backup** (Me > Data & privacy) instead, then **Restore encrypted backup** on the new address.

## Using local Ollama with the deployed site

Ollama runs on your own computer at `http://localhost:11434`. A hosted site can still use it from that computer, with two extra steps.

**1. Allow the site's address in Ollama.** Ollama only accepts browser requests from addresses it is told to trust. Set `OLLAMA_ORIGINS` to your site's origin (scheme and host, no path, for example `https://<project>.vercel.app` or `https://<your-username>.github.io`), then restart Ollama:

- **macOS (Ollama app):** run the command below in Terminal, then quit and reopen Ollama.

  ```bash
  launchctl setenv OLLAMA_ORIGINS "https://<project>.vercel.app"
  ```

- **Linux (systemd service):** run `sudo systemctl edit ollama`, add the two lines below, save, then run `sudo systemctl restart ollama`.

  ```ini
  [Service]
  Environment="OLLAMA_ORIGINS=https://<project>.vercel.app"
  ```

- **Windows:** add a user environment variable `OLLAMA_ORIGINS` with the value `https://<project>.vercel.app` (Settings > System > About > Advanced system settings > Environment Variables), then quit and restart Ollama from the system tray.

**2. Let the browser reach localhost.** A secure (https) page talking to `http://localhost` is treated specially by browsers:
- Chrome, Edge and Firefox allow it. Recent versions of Chrome may show a prompt asking whether the site may access devices on your local network: choose **Allow**.
- Safari is stricter about secure pages calling `http://localhost`, and may block it. If Test connection fails in Safari but works in Chrome, this is why; use Chrome or Firefox for local AI, or run Atomic from `http://localhost:8000` on that computer.

Then open **Me > AI**, choose **Local Ollama**, and press **Test connection**.

The security policy in `index.html` only lets the app reach Ollama at `localhost` or `127.0.0.1`. If you run Ollama on another machine (for example `http://192.168.1.20:11434`), add that address to `connect-src` in `index.html`.

Local Ollama only works on the computer where Ollama runs. On a phone, Chat falls back to offline reflections unless you choose a cloud provider.

## Running it locally instead

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. Any static file server works; ES modules do not load from `file://`.
