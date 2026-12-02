/**
 * video.js — a self-playing animation (10 seconds, loops seamlessly) for a
 * LinkedIn video: Guy Parmelin's box is swiped away (right to left), and
 * many politicians the website offers pass by quickly, each with the
 * Gesamtübereinstimmung if they replaced him. The swiping stops at the
 * SVP's Zweierticket (Thomas Aeschi, then Michael Graber), then at the
 * Greens' Sprengkandidatin Delphine Klopfenstein Broggini, then back at
 * Parmelin.
 *
 * The numbers are calculated from site/data/data.json with the website's
 * own building blocks (the five comparisons, the versions of the Council,
 * the overlap score). Only the few lines that combine them (evaluate,
 * average) are repeated here, as in site/js/app.js, which does not export
 * them.
 *
 * Everything on screen is a function of the time t (seconds): render(t).
 * The first and the last frame are the same (today's value, Guy Parmelin),
 * so the video can play in a loop; the first frame also works as a still.
 * Keys: Space plays / pauses, R goes back to the start, ← → step by one second. URL parameters: ?t=4.5 shows that moment,
 * ?play starts at once, ?today=2026-11-19 calculates for that day
 * (default: today).
 */

import { buildComparisons, ageOn } from "../site/js/comparisons.js";
import { buildVersions } from "../site/js/council.js";
import { overlap, toShares } from "../site/js/metrics.js";
import { t as text, fmt } from "../site/js/i18n.js";

const SITE = "../site/";
const DURATION = 10;

/**
 * Where the swiping stops, in this order, and the line above each name.
 * Names as in the website's data: official candidates (data/candidates.csv),
 * members of the Federal Assembly or of a cantonal government ("Weitere
 * Politiker:innen").
 */
const STOPS = [
  { name: "Thomas Aeschi", tag: "SVP-Zweierticket" },
  { name: "Michael Graber", tag: "SVP-Zweierticket" },
  { name: "Delphine Klopfenstein Broggini", tag: "Sprengkandidatin" },
];

/**
 * The runs of swiping: when they start and end (seconds) and how many
 * politicians pass by on the way (more in the same time = faster). Each
 * run ends at the next stop; the last one at Parmelin.
 */
const RUNS = [
  { from: 0.8, to: 2.0, count: 10 },
  { from: 3.4, to: 4.5, count: 14 },
  { from: 5.9, to: 7.1, count: 18 },
  { from: 8.7, to: 9.7, count: 8 },
];

/** Space between two boxes while they are swiped (px) */
const GAP = 48;

/** Which politicians pass by: always the same (seeded); change for others */
const SEED = 26;

/** The line below the person: the other people the website offers */
const MORE = "Und fast 400 weitere Politiker:innen zur Auswahl";

/** One beat of the arrow after the address (seconds; must divide DURATION) */
const PULSE = 2.5;

// --- The numbers (as in site/js/app.js) -------------------------------------------

function evaluate(cmp, members, day) {
  const categories = cmp.categories(members, day);
  const pop = cmp.population(day, categories);
  if (!pop) return { available: false };
  const counts = Object.fromEntries(categories.map((c) => [c, 0]));
  for (const m of members) counts[cmp.categoryOf(m, day)] += 1;
  const q = Object.fromEntries(categories.map((c) => [c, pop.values[c] ?? 0]));
  return { available: true, score: overlap(toShares(counts), toShares(q)) };
}

function average(results) {
  const scores = results.filter((r) => r.available).map((r) => r.score);
  return scores.reduce((a, b) => a + b, 0) / scores.length;
}

/**
 * Today's Council, the member who is leaving (left_office_date in the
 * future), the overall score with each person where the swiping stops, and
 * the politicians who pass by on the way, with theirs.
 */
function calculate(data, day) {
  const comparisons = buildComparisons(data);
  const council = buildVersions(data.councillors).find(
    (c) => c.start <= day && (!c.end || c.end >= day),
  );
  const seat = council.members.find(
    (m) => m.leftOfficeDate && m.leftOfficeDate > day,
  );
  const others = council.members.filter((m) => m !== seat);
  const score = (members) =>
    average(comparisons.map((cmp) => evaluate(cmp, members, day)));
  // The new member keeps the seat; gender, party, language, age and region change
  const withPerson = (p) =>
    score([
      ...others,
      { ...seat, ...p, parties: [{ party: p.party, from: null }] },
    ]);

  // Official candidates first (their photos), then the other politicians
  const pool = [
    ...data.candidates,
    ...data.parliament.members,
    ...data.cantonal.members,
  ];
  const people = STOPS.map(({ name, tag }) => {
    const p = pool.find((c) => c.name === name);
    if (!p) throw new Error(`${name} is not in the website's data`);
    if (ageOn(p.birthDate, day) < 18)
      throw new Error(`${name} is under 18 on ${day}`);
    return { ...p, tag, overall: withPerson(p) };
  });
  // Passing by: members of parliament as in "Weitere Politiker:innen" (in
  // office, at least 18), with a photo by the Parliamentary Services (so
  // the credits stay short), in a random but fixed order
  const rand = random(SEED);
  const passing = data.parliament.members
    .filter(
      (p) =>
        (!p.leftOfficeDate || p.leftOfficeDate > day) &&
        ageOn(p.birthDate, day) >= 18 &&
        !STOPS.some((s) => s.name === p.name) &&
        PARLIAMENT_PHOTO.test(p.portrait?.author ?? ""),
    )
    .map((p) => ({ p, key: rand() }))
    .sort((a, b) => a.key - b.key)
    .slice(0, RUNS.reduce((n, r) => n + r.count, 0))
    .map(({ p }) => ({ ...p, overall: withPerson(p) }));
  const party = comparisons.find((cmp) => cmp.key === "party");
  return {
    seat,
    today: score(council.members),
    people,
    passing,
    partyLabel: (p) => party.choiceLabel(p),
  };
}

// --- Small helpers ---------------------------------------------------------------

const clamp = (x) => Math.min(1, Math.max(0, x));
/** Progress from 0 to 1 while t goes from a to b */
const seg = (t, a, b) => clamp((t - a) / (b - a));
const easeInOut = (x) => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2);

function el(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

/** "+0.9" / "−5.8" / "±0.0" percentage points */
function points(share) {
  const pp = share * 100;
  if (Math.abs(pp) < 0.05) return `±${fmt.dec(0)}`;
  return `${pp > 0 ? "+" : "−"}${fmt.dec(Math.abs(pp))}`;
}

function flag(code, canton) {
  const img = el("img", "flag");
  img.src = `${SITE}img/flags/${code}.svg`;
  img.alt = text("cantonFlag", canton);
  return img;
}

function portrait(p) {
  const img = el("img", "portrait");
  img.src = SITE + p.portrait.image;
  img.alt = "";
  return img;
}

/** Numbers in a fixed order (the same every time), 0 to 1 */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** The Parliamentary Services sign in German, French, Italian or English */
const PARLIAMENT_PHOTO =
  /Parliamentary Services|Services du Parlement|Assemblea Federale|Parlamentsdienste/i;

/** "Parlamentsdienste; Bricetofly (CC0)": who took the photos shown */
function credits(people) {
  const authors = [];
  for (const p of people) {
    const raw = p.portrait?.author ?? "";
    const author = PARLIAMENT_PHOTO.test(raw)
      ? "Parlamentsdienste"
      : raw || "Urheber unbekannt";
    const label = p.portrait?.license === "CC0" ? `${author} (CC0)` : author;
    if (!authors.includes(label)) authors.push(label);
  }
  return `Fotos: ${authors.join("; ")}, via Wikimedia Commons`;
}

// --- The video -----------------------------------------------------------------------

/**
 * Builds the DOM once and returns render(t).
 *
 * Always on screen: the address (www.bundesrat.fyi), the title, the
 * Gesamtübereinstimmung box, the line about the other politicians and the
 * credits. Between them, a row of boxes swiped from right to left: Guy
 * Parmelin (today), politicians passing by, Thomas Aeschi, more passing by,
 * Michael Graber, more, Delphine Klopfenstein Broggini, more, Parmelin again (the
 * last frame is the same as the first, so the video loops without a jump).
 * The Gesamtübereinstimmung is always that of the box in the middle.
 */
function build(stage, m) {
  const { seat, today, people, passing, partyLabel } = m;

  // The address, made to look like a link: with an arrow pointing right
  // (as on the website's buttons: square line ends)
  const url = el("p", "url");
  url.append(el("span", null, "www.bundesrat.fyi"));
  url.insertAdjacentHTML(
    "beforeend",
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg>',
  );
  const arrow = url.lastElementChild;

  const title = el("h1", "title", `Wer ersetzt ${m.seat.name}?`);

  // The Gesamtübereinstimmung: today, then with each candidate
  const scoreBox = el("div", "box score-box");
  const context = el("p", "score-context");
  const value = el("p", "score-value");
  scoreBox.append(
    el("p", "score-label", "Gesamtübereinstimmung"),
    context,
    value,
    el(
      "p",
      "score-caption",
      "Durchschnitt aus Geschlecht, Partei, Sprache, Alter und Herkunft nach Grossregion",
    ),
    el(
      "p",
      "score-caption",
      "100 % = gleiche Zusammensetzung wie die Bevölkerung",
    ),
  );

  // The row of boxes, one in view at a time
  const slot = el("div", "slot");
  const card = (p, { className = "", tag, note, change }) => {
    const box = el("div", `box person ${className}`);
    const who = el("div", "who");
    if (tag) who.append(el("p", "tag", tag));
    const meta = el("p", "meta");
    meta.append(
      flag(p.cantonCode, p.canton),
      partyLabel(p.party ?? p.parties.at(-1).party),
    );
    who.append(el("p", "name", p.name), meta);
    if (note) who.append(el("p", "note", note));
    box.append(portrait(p), who);
    if (change !== undefined) {
      const result = el("div", "result");
      result.append(
        el("strong", null, points(change)),
        el("span", null, "Prozentpunkte"),
      );
      box.append(result);
    }
    slot.append(box);
    return box;
  };
  // Guy Parmelin, who is leaving (white, as on the website)
  const leaving = () => ({
    box: card(seat, {
      className: "is-leaving",
      note: `Tritt am ${fmt.date(seat.leftOfficeDate)} zurück`,
    }),
    overall: today,
    context: `Heute, mit ${seat.name}`,
  });
  const instead = (p, tag) => ({
    box: card(p, { tag, change: p.overall - today }),
    overall: p.overall,
    context: `Mit ${p.name} statt ${seat.name}`,
  });
  // The row: Parmelin, run 1, stop 1, run 2, stop 2, …, last run, Parmelin
  const row = [leaving()];
  const stops = [0]; // where in the row the swiping stops
  let next = 0;
  RUNS.forEach((run, k) => {
    for (const p of passing.slice(next, next + run.count))
      row.push(instead(p, text("chamberMember", p.chamber, p.gender)));
    next += run.count;
    row.push(k < people.length ? instead(people[k], people[k].tag) : leaving());
    stops.push(row.length - 1);
  });

  const more = el("p", "more", MORE);
  const credit = el("p", "credits", credits([seat, ...people, ...passing]));
  stage.append(url, title, scoreBox, slot, more, credit);
  const step = slot.offsetWidth + GAP; // from one box to the next

  return function render(t) {
    // The arrow after the address moves 3 px to the right and back. One
    // beat every 2.5 s (four per round), at rest at 0 s and 10 s, so the
    // loop stays seamless.
    const beat = (1 - Math.cos((2 * Math.PI * t) / PULSE)) / 2;
    arrow.style.transform = `translateX(${3 * beat}px)`;

    // Where in the row we are (0 = Parmelin; 1.5 = halfway between the
    // second and the third box): each run starts slowly, speeds up and
    // slows down again to stop exactly at the next stop
    let at = 0;
    RUNS.forEach((run, k) => {
      if (t >= run.from)
        at = stops[k] + (stops[k + 1] - stops[k]) * easeInOut(seg(t, run.from, run.to));
    });

    // Each box at its place in the row; only the ones near view are drawn
    row.forEach((r, i) => {
      const offset = i - at;
      const style = r.box.style;
      if (Math.abs(offset) < 1.2) {
        style.visibility = "visible";
        style.transform = `translateX(${(offset * step).toFixed(2)}px)`;
      } else {
        style.visibility = "hidden";
      }
    });

    // The Gesamtübereinstimmung with the box closest to the middle
    const shown = row[Math.round(at)];
    value.textContent = fmt.pct(shown.overall);
    context.textContent = shown.context;
  };
}

// --- Playback ------------------------------------------------------------------------

async function main() {
  const params = new URLSearchParams(location.search);
  const local = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const day =
    params.get("today") ??
    `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`;
  const data = await (await fetch(`${SITE}data/data.json`)).json();
  const model = calculate(data, day);
  const render = build(document.getElementById("stage"), model);
  await document.fonts.ready;

  let time = Math.min(Number(params.get("t") ?? 0), DURATION);
  let playing = params.has("play");
  let last = null;
  const clock = document.getElementById("clock");

  function frame(now) {
    // Plays in a loop: the last frame is the same as the first
    if (playing && last !== null)
      time = (time + (now - last) / 1000) % DURATION;
    last = now;
    render(time);
    clock.textContent = `${time.toFixed(1)} s / ${DURATION} s${playing ? "" : " (Pause)"}`;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  document.addEventListener("keydown", (e) => {
    if (e.key === " ") {
      e.preventDefault();
      playing = !playing;
    } else if (e.key === "r" || e.key === "R") {
      time = 0;
      playing = false;
    } else if (e.key === "ArrowLeft") {
      time = Math.max(0, time - 1);
    } else if (e.key === "ArrowRight") {
      time = Math.min(DURATION, time + 1);
    }
  });

  // For checking single frames (or rendering frame by frame later)
  window.renderAt = (t) => render(t);
  window.videoModel = model;
}

main();
