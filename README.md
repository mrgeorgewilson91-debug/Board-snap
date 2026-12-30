# Board snap (full app) on Vercel

The whole Board snap app (landing page, live games, current and completed games,
highlights, analysis with Stockfish and the move demo) as a normal website.
Photos are read by Claude through your own server function, so visitors don't need
a Claude account.

```
index.html             the app
api/read-board.js      photo -> Claude -> board (runs on Vercel with your API key)
api/store.js           shared storage for members, games and highlights (Upstash Redis)
manifest.webmanifest   lets phones install it with its own name and icon
icon.svg               app icon
```

## Members and shared games
- The first time someone opens the app on a device, it asks their name and a PIN
  (4 to 8 digits). Names are unique: a name that's taken can't be chosen again.
- To use your name on another device, type it with your PIN and tap **Claim this name**.
  After 10 wrong PINs a name is locked for 15 minutes.
- Names made before PINs existed are asked to choose a PIN the next time they open the app.
- The name is remembered on each device, with a "Not you? Switch" option.
- Games, highlights, photos and Stockfish results are saved on your Vercel server, so
  **everyone sees everyone's games**. Each game shows who started it.
- **Members** (third card on the home page) lists everyone; tap one to see their games.

### Turn on the shared storage (one time, free)
1. Vercel -> your project -> **Storage** tab (or **Marketplace**) -> **Upstash Redis**
   (shown as "Upstash for Redis") -> Create / Install.
2. Pick the free plan and a region near you, then **Connect** it to this project.
   Vercel adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` for you.
3. Redeploy (Deployments -> latest -> ... -> Redeploy).

Until storage is connected the app still works, but games are saved only on each device
and the Members page stays empty.

### Who can see and change things
- Anyone with your site's address can **see** all members, games and highlights.
- If you set `ACCESS_CODE`, people need it to **save** anything or read photos
  (they type it once when entering their name). Without it, anyone can add games.

## Updating your existing Vercel project
Replace the files in your GitHub repository with these (keep `read-board.js` inside the
`api` folder), commit, and Vercel redeploys by itself. Your environment variables stay.

## Environment variables (Vercel -> Project -> Settings -> Environment Variables)
| Name | Value | |
|---|---|---|
| `ANTHROPIC_API_KEY` | your `sk-ant-...` key | required |
| `ACCESS_CODE` | a password you choose | recommended; needed to save games and read photos |
| `ANTHROPIC_MODEL` | model for "Normal photo" | optional, default `claude-sonnet-5-5` |
| `MODEL_CLEAR` | model for "Clear photo" | optional, default `claude-haiku-5-5` |
| `MODEL_BLURRY` | model for "Blurry photo" | optional, default `claude-opus-5-5` |

Redeploy after changing variables.

## Files
`api/store.js` is the shared database endpoint (members, games, highlights, photos).
