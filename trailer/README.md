# The RSDP Live! trailer

A 56-second promo video, made with [Remotion](https://www.remotion.dev/) (video written as React code). It is a
folder of its own, not one of the site's npm workspaces, so the site never installs or ships any of it.

Everything on screen is the real site, recorded from a **local copy** with made-up players. Nothing is recorded
from, or sent to, the live site: `capture.mjs` refuses a `fly.dev` address.

## Making it again

1. Build the site (`npm ci && npm run build`) and start a local copy, say on port 3077. In `apps/server`:
   `NODE_ENV=production PORT=3077 PGLITE_DIR=/tmp/trailer-db ADMIN_KEY=<any 26 or more characters> node --import tsx src/index.ts`
2. Record the footage (about five minutes; six browser windows play Hold'em, a run-it-twice hand, a bomb pot,
   Omaha, Stud, Razz and Badugi):

   ```
   BASE_URL=http://localhost:3077 OUT=/tmp/cap node trailer/capture/capture.mjs
   python3 trailer/capture/frames2mp4.py /tmp/cap/hero trailer/public/hero.mp4
   python3 trailer/capture/frames2mp4.py /tmp/cap/phone trailer/public/phone.mp4
   cp /tmp/cap/{plo-mid,stud-mid,razz-mid,badugi-mid,fairness}.png trailer/public/
   ```

   The second command prints when each hand started and ended, in seconds. The cards are random, so a new
   recording needs the clip start times in `src/Trailer.tsx` (the `at=` numbers) set from that list.
3. Make the music: `cd trailer && python3 music/make_music.py` (needs numpy). It writes `public/music.wav`, an
   original track built from sine waves and noise at 120 beats a minute. Scene lengths in `src/Trailer.tsx` are
   whole beats, so keep them multiples of 30 frames if you change them.
4. `npm ci && npm run render`. The video lands in `trailer/out/`.

`remotion.config.ts` points at the Chromium that Claude cloud sessions have; on another machine delete that line
and Remotion downloads its own.

## The fast cut

`src/Punchy.tsx` is a second, 32-second version: hard cuts, big words that land once, and a dance track with a tune at 150 beats a
minute (a beat is 12 frames). It uses the same footage. `python3 music/make_music_punchy.py`, then
`npm run render:punchy`.

## Notes

- The words on screen must stay true to the site, like the public pages: no "independent" or "tamper-proof"
  about the fairness checks.
- The PokerNow comparison names PokerNow in words only (no logo, artwork or footage). Each row was checked against
  its public plans page on 29 Dec 2026, apart from the games and tournament-start rows, which come from John's own
  use of it. Re-check before reusing the scene: their plans change.
- Remotion is free for individuals and small teams; a company of four or more people needs a paid licence
  (https://www.remotion.dev/license).
