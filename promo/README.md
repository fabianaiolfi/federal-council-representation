# LinkedIn videos

Self-playing animations (10 seconds, loop seamlessly, no sound) to record
as videos for LinkedIn. They are **not part of the website**: this folder
is not published.

| Page | Post | Shows |
|---|---|---|
| `video.html` | `261204_linkedin_post.txt` | "Wer ersetzt Guy Parmelin?": many politicians swiped past, stopping at the SVP's Zweierticket (Thomas Aeschi, Michael Graber) and the Greens' Sprengkandidatin Delphine Klopfenstein Broggini |
| `261120_video.html` | `261120_linkedin_post.txt` | "Wie gut bildet der Bundesrat die Bevölkerung ab?": three of the eight official candidates (Thomas Aeschi, Céline Amaudruz, Marco Chiesa) |

What `video.html` shows:

| Time | |
|---|---|
| always | the address "www.bundesrat.fyi →" (every 2.5 s the arrow moves gently to the right and back), the title "Wer ersetzt Guy Parmelin?", the box "Gesamtübereinstimmung" with its value and the two explanations from the website ("Durchschnitt aus …", "100 % = …"), the line "Und fast 400 weitere Politiker:innen zur Auswahl", and at the bottom the photo credits |
| 0 s | today's value, and below it Guy Parmelin (with the day he leaves office): the first frame also works as a still, since LinkedIn doesn't always play videos by itself |
| 0.8–2.0 s | Parmelin's box is swiped away to the left; 10 members of parliament pass by (slowly, fast, slowly again), each box with the change in percentage points; the value above is always that of the box in the middle |
| 2.0 s | the swiping stops at Thomas Aeschi ("SVP-Zweierticket", −5.8) |
| 3.4–4.5 s | 14 more pass by |
| 4.5 s | it stops at Michael Graber ("SVP-Zweierticket", −3.0) |
| 5.9–7.1 s | 18 more pass by, the fastest run |
| 7.1 s | it stops at Delphine Klopfenstein Broggini ("Sprengkandidatin", +0.1) |
| 8.7–9.7 s | 8 more pass by, and it stops at Guy Parmelin and today's value |
| 10 s | the same picture as at 0 s: the video can play in a loop without a visible jump |

Set in `promo/video.js`: `STOPS` (where the swiping stops, names as in the
website's data: official candidates, members of the Federal Assembly or of a
cantonal government, and the line above the name), `RUNS` (when each run of
swiping starts and ends, and how many people pass by), `SEED` (which members
of parliament pass by: a random but fixed choice among those in "Weitere
Politiker:innen" with a photo by the Parliamentary Services, so the credits
stay short) and `MORE` (the line below the boxes).

The numbers are calculated from `site/data/data.json` with the website's own
code (`site/js/comparisons.js`, `council.js`, `metrics.js`). They were checked
against the website's editor.
The leaving member and the candidates' details come from the data, so the
video updates itself when the data changes.

## Open it

The page needs the files in `site/`, so serve the whole repository (not
just `site/`):

```bash
python3 -m http.server 8000      # in the repository folder
```

Then open <http://localhost:8000/promo/video.html> in Chrome (or
`261120_video.html` for the first video).

| Key | Action |
|---|---|
| Space | play / pause (plays in a loop) |
| R | back to the start (paused) |
| ← → | one second back / forward |

URL parameters: `?t=4.5` shows that moment, `?play` starts at once,
`?today=2026-11-19` calculates for that day (default: today).

## Record it (macOS, no extra software)

The video area (light grey) is 540 × 675 points. On a Retina screen (every
current Mac) that is exactly **1080 × 1350 pixels: 4:5 portrait**, the size
LinkedIn recommends for the feed.

1. Open the page, make the browser window big enough to show the whole
   grey area, and press **R**.
2. Press **Cmd + Shift + 5**, choose **"Record Selected Portion"**, and
   drag the frame exactly around the grey area (it snaps to nothing, so
   zoom in on the corners; a few pixels of dark border can be cut later).
3. Click **Record**, then press **Space** on the page. Let it play once
   (10 seconds) or a few times, then stop the recording (stop button in
   the menu bar).
4. Open the file in **QuickTime Player**: Edit → Trim. Start at the moment
   you pressed Space and end exactly one or more rounds (10 seconds each)
   later, while Guy Parmelin is shown. File → Export As → 1080p.
5. Upload the file directly to LinkedIn (not as a YouTube link).

If the recording stutters, close other apps and try again; or render it
frame by frame (`window.renderAt(t)` draws any moment, for a script with
Puppeteer and ffmpeg).

## Photo credits

The line at the bottom names the photographers of the portraits shown
(Schweizerische Bundeskanzlei, Parlamentsdienste; their licences ask for
attribution). Keep it in the
video, or name them in the post.
