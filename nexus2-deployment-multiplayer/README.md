# Nexus 2: Esports Rush — Deployment Guide

## Architecture
- **Game Server** → Railway (Node.js + Socket.IO)
- **Game Client** → itch.io (static HTML, uploaded as ZIP)

---

## Step 1 — Deploy the server to Railway

1. Push this entire repo to GitHub (including `server/` and `package.json`)
2. Go to https://railway.app → **New Project → Deploy from GitHub Repo**
3. Select your repo — Railway auto-detects Node.js and runs `npm start`
4. Go to your service → **Settings → Networking → Generate Domain**
5. Copy your domain — it looks like:
   `https://nexus2-production-xxxx.up.railway.app`

**Set environment variables** (Railway dashboard → Variables):
```
CLIENT_ORIGIN=https://your-username.itch.io
PORT=3000  ← Railway sets this automatically, you don't need to add it
```

---

## Step 2 — Update the client with your Railway URL

Open `public/index.html` and find this block near the top of the `<script>` tag:

```js
const CONFIG = {
  SERVER_URL: 'https://YOUR-RAILWAY-URL.up.railway.app',
  ...
};
```

Replace `YOUR-RAILWAY-URL` with your actual Railway domain from Step 1.

---

## Step 3 — Upload to itch.io

1. ZIP the entire `public/` folder  
   (the ZIP should contain `index.html` at its root, not inside a subfolder)
2. Go to https://itch.io → **Create new project**
3. Set **Kind of project** → HTML
4. Upload your ZIP under **Uploads**
5. Check **This file will be played in the browser**
6. Set viewport size: **1280 × 720** (or check **Full screen button**)
7. Save → **View page** to test

---

## Step 4 — Lock down CORS (optional but recommended)

Once your itch.io page URL is known (e.g. `https://yourname.itch.io/nexus2`),
go to Railway → Variables and set:

```
CLIENT_ORIGIN=https://itch.io
```

itch.io embeds games inside an iframe from the `itch.io` domain, so
setting origin to `https://itch.io` is the right value.

---

## Checklist

- [ ] Repo pushed to GitHub
- [ ] Railway project created with public domain
- [ ] `SERVER_URL` in `public/index.html` updated to Railway domain
- [ ] `public/` zipped and uploaded to itch.io as HTML game
- [ ] WebSocket connection visible in browser DevTools → Network → WS tab

---

## Troubleshooting

**"Cannot connect to game server" banner appears**
→ Your `SERVER_URL` in `index.html` is wrong or Railway domain isn't enabled

**Game loads but rooms don't work**
→ Open DevTools Console — look for CORS errors. Set `CLIENT_ORIGIN` in Railway to `https://itch.io`

**Railway free tier notes**
→ $5/month credit included. Upgrade to Hobby ($5/month flat) for always-on hosting.
