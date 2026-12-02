/**
 * app.js — loads data/data.json, does the calculations and fills the page
 * (index.html). All text comes from i18n.js.
 *
 * Pattern (no framework needed at this size):
 *   - `base`  : everything that never changes, computed once from the data
 *               (every version of the Council since 1848 with the result
 *               of each comparison, see comparisons.js)
 *   - `state` : what the user picked — which version is shown, and which
 *               members they replaced with a person of their own
 *   - setup*(): build the page once
 *   - update(): show the version described by `state`.
 *               Called on start and on every change of `state`.
 *
 * What visitors do is reported with track() (analytics.js), which sends
 * nothing without their consent. The events are listed in the README.
 */

import { t, fmt, fillText } from "./i18n.js";
import { overlap, toShares } from "./metrics.js";
import { buildVersions } from "./council.js";
import { buildComparisons, ageOn, partyOn } from "./comparisons.js";
import { drawStepChart } from "./chart.js";
import { setupAnalytics, track, trackOnce } from "./analytics.js";
import { loadContent } from "./content.js";

const state = {
  index: 0, // which version is shown (0 = 1848)
  // Members replaced by the user, per version:
  //   { [version index]: { [member number]: choice } }
  // choice = { mode, gender, party, language, age, name?, personId?, variant? }
  //   mode: "custom" (put together by the user), "list" (a person from
  //   data/candidates.csv) or "best" (a profile that maximises the score)
  replacements: {},
  editing: null, // number of the member whose replacement is being edited
  historyFocus: null, // line pinned in the history chart ("overall", "gender", …)
};
let base; // set in main()

// Small helpers ------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

/** Create an element with optional class and text (text is never parsed as HTML). */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Today's date as "YYYY-MM-DD" in the visitor's local time zone. */
function todayIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "Karin Keller-Sutter" -> "KK" (first letter of first and last name). */
function initials(name) {
  const parts = name.split(/\s+/);
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

/** "Ludwig von Moos" -> "von Moos", "Karin Keller-Sutter" -> "Keller-Sutter". */
function lastName(name) {
  const parts = name.split(/\s+/);
  const last = parts.length - 1;
  // keep a lowercase particle ("von", "de") that belongs to the last name
  return last > 0 && /^[a-zäöü]/.test(parts[last - 1])
    ? `${parts[last - 1]} ${parts[last]}`
    : parts[last];
}

const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Parameters for analytics events (analytics.js) ----------------------------------

/** The Council shown, by its first day: { council_start: "1999-04-01" }. */
function councilParams() {
  return { council_start: base.versions[state.index].start };
}

/** The member being replaced, and the shown Council. */
function seatParams(number) {
  const m = base.versions[state.index].members.find((x) => x.number === number);
  return { ...councilParams(), councillor: m.name };
}

/** The profile of a new person: how it was made, and its five properties. */
function profileParams(choice) {
  const group = base.ageGroups.find((g) => choice.age >= g.min && (g.max === null || choice.age <= g.max));
  return {
    mode: choice.mode,
    gender: choice.gender,
    party: choice.party ?? "",
    language: choice.language,
    age: choice.age,
    age_group: group?.key ?? "",
    region: choice.region,
    canton: choice.cantonCode ?? "",
    ...(choice.name && { candidate: choice.name }),
  };
}

// Data & model ---------------------------------------------------------------------

async function loadData() {
  const res = await fetch("data/data.json", { cache: "no-cache" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Pick the values of the given categories: ({a: 1, b: 2, c: 3}, ["a", "c"]) -> {a: 1, c: 3}. */
function only(values, categories) {
  return Object.fromEntries(categories.map((c) => [c, values[c] ?? 0]));
}

/**
 * One comparison for one set of members on one day: categories, the
 * members in each category, Council shares (p), population shares (q) and
 * the overlap score. `available: false` if the BFS has no data for that time.
 */
function evaluate(cmp, members, day) {
  const categories = cmp.categories(members, day);
  const pop = cmp.population(day, categories);
  if (!pop) return { key: cmp.key, available: false };
  const groups = Object.fromEntries(categories.map((c) => [c, []]));
  for (const m of members) groups[cmp.categoryOf(m, day)].push(m);
  const p = toShares(Object.fromEntries(categories.map((c) => [c, groups[c].length])));
  const q = toShares(only(pop.values, categories));
  return { key: cmp.key, available: true, categories, groups, p, q, pop, score: overlap(p, q) };
}

/** Overall score: the average of all comparisons that have data. */
function average(results) {
  const scores = results.filter((r) => r.available).map((r) => r.score);
  return scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
}

/**
 * The fixed part: every version of the Council since 1848 (up to today),
 * each with the result of every comparison and their average.
 *
 * Each version is measured on one day (`day`): past versions on the day
 * they took office, the Council in office as of today (so ages are today's
 * ages and the latest population figures apply).
 */
function computeBase(data, today) {
  const comparisons = buildComparisons(data);
  const isInOffice = (c) => c.start <= today && (!c.end || c.end >= today);
  const versions = buildVersions(data.councillors)
    .filter((c) => c.start <= today)
    .map((c) => {
      const day = isInOffice(c) ? today : c.start;
      const results = comparisons.map((cmp) => evaluate(cmp, c.members, day));
      return { ...c, day, results, overall: average(results) };
    });

  // The version in office today (-1 if today has an empty seat,
  // e.g. a successor is missing in the CSV).
  const currentIndex = versions.findIndex(isInOffice);

  return {
    today,
    comparisons,
    versions,
    currentIndex,
    candidates: data.candidates ?? [], // people for "Offizielle Kandidierende"
    // The 26 cantons for the editor: code, name, Grossregion, languages
    cantons: data.cantons ?? [],
    // "Weitere Politiker:innen": the members of both chambers and of
    // the cantonal governments
    parliamentarians: [...(data.parliament?.members ?? []), ...(data.cantonal?.members ?? [])],
    ageGroups: data.age.groups,
  };
}

/**
 * A person created by the user, standing in for member `m`. They keep m's
 * place in the seniority order; their birth date is derived from the chosen
 * age on the day the version is measured.
 */
function newMember(m, choice, day) {
  // A named person: an official candidate or a member of parliament
  const person = choice.personId
    ? base.candidates.find((p) => p.id === choice.personId)
    : choice.parliamentarianId
      ? base.parliamentarians.find((p) => p.id === choice.parliamentarianId)
      : null;
  return {
    ...m,
    isNew: true,
    fromList: Boolean(choice.name), // a named person from the list
    replaces: m,
    name: choice.name ?? t(choice.gender === "female" ? "newFemale" : "newMale"),
    gender: choice.gender,
    language: choice.language,
    region: choice.region,
    cantonCode: choice.cantonCode ?? null, // known for a person from the list only
    canton: person?.canton ?? (choice.cantonCode ? cantonOf(choice.cantonCode)?.name : null) ?? null,
    partyLabel: person?.partyLabel ?? null, // a member of parliament's own party ("EDU")
    parties: choice.party ? [{ party: choice.party, from: null }] : m.parties,
    age: choice.age,
    birthDate: `${String(Number(day.slice(0, 4)) - choice.age).padStart(4, "0")}${day.slice(4)}`,
    portrait: person?.portrait ?? null,
  };
}

/** A canton by its code ("VD"): { code, name, region, languages } */
const cantonOf = (code) => base.cantons.find((c) => c.code === code);

/**
 * The canton of a profile, and what follows from it: the Grossregion, and
 * the language if the profile's one isn't spoken there (the canton's main
 * language instead).
 */
function setCanton(choice, code) {
  const canton = cantonOf(code);
  choice.cantonCode = code;
  choice.region = canton.region;
  if (!canton.languages.includes(choice.language)) choice.language = canton.languages[0];
}

/** Everything that is shown for the current `state`. */
function computeView() {
  const c = base.versions[state.index];
  const changes = state.replacements[state.index] ?? {};
  const isModified = Object.keys(changes).length > 0;
  const members = c.members.map((m) => (changes[m.number] ? newMember(m, changes[m.number], c.day) : m));
  const results = isModified
    ? base.comparisons.map((cmp) => evaluate(cmp, members, c.day))
    : c.results;
  return {
    version: c, // the real Council (its results are the reference for changes)
    isCurrent: state.index === base.currentIndex,
    isModified,
    members,
    overall: average(results),
    results,
  };
}

/** Short label for a version's time in office: "2019 – 2022", "2025 – heute". */
function periodLabel(c, isCurrent) {
  const from = c.start.slice(0, 4);
  if (isCurrent) return t("periodCurrent", from);
  const to = c.end.slice(0, 4);
  if (from !== to) return t("periodYears", from, to);
  // Within one year: "2023" for a full calendar year, else "März – Juli 1912"
  if (c.start.endsWith("-01-01") && c.end.endsWith("-12-31")) return from;
  return t("periodMonths", fmt.month(c.start), fmt.month(c.end), from);
}

// Setup: build the page once -----------------------------------------------------

/** Page title, description and every element with a data-i18n="key" attribute. */
function setupStaticText() {
  document.title = t("pageTitle");
  document.querySelector('meta[name="description"]').content = t("pageDescription");
  fillText();
}

/**
 * Navigation in the panel head: previous/next buttons, the slider, and the
 * ← → keys anywhere on the page. All of them just change state.index.
 */
function setupNavigator() {
  const panel = $("council-panel");
  const head = $("panel-head");
  const range = $("nav-range");
  const last = base.versions.length - 1;
  head.setAttribute("role", "region");
  head.setAttribute("aria-label", t("navLabel"));
  $("nav-prev").setAttribute("aria-label", t("navPrev"));
  $("nav-next").setAttribute("aria-label", t("navNext"));
  range.setAttribute("aria-label", t("navSlider"));
  range.max = last;

  const go = goTo;
  $("nav-prev").addEventListener("click", () => go(state.index - 1, "button"));
  $("nav-next").addEventListener("click", () => go(state.index + 1, "button"));
  // Reported once the slider is let go, not for every step on the way
  range.addEventListener("input", () => go(Number(range.value)));
  range.addEventListener("change", () => track("select_council", { method: "slider", ...councilParams() }));

  // Arrow keys step through the versions, unless the focus is in a form
  // control that uses the arrow keys itself (slider, radio buttons).
  document.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest("input, select, textarea, [contenteditable]")) return;
    if (e.key === "ArrowLeft") go(state.index - 1, "key");
    else if (e.key === "ArrowRight") go(state.index + 1, "key");
    else return;
    e.preventDefault();
  });

  setupTicks(last);
  head.hidden = false;
  panel.hidden = false;

  // Show the score in the panel head only once the big number has scrolled
  // past, under the stuck head (not while reading the intro above it).
  // Checked on every scroll (two position reads, cheap), so it is also
  // right after a jump (reload, link) that skips over the number.
  const score = $("score-value");
  const check = () => {
    const past = score.getBoundingClientRect().bottom <= head.getBoundingClientRect().bottom;
    head.classList.toggle("show-score", past);
  };
  addEventListener("scroll", check, { passive: true });
  addEventListener("resize", check);
  check();
}

/**
 * Show version `index` (from the buttons, slider, arrow keys or the chart).
 * `method` names the control for analytics (the slider reports itself).
 */
function goTo(index, method) {
  const next = Math.min(Math.max(index, 0), base.versions.length - 1);
  if (next === state.index) return;
  state.index = next;
  closeEditor({ refocus: false });
  update();
  if (method) track("select_council", { method, ...councilParams() });
}

/**
 * Year labels under the slider. The slider moves in versions, not years,
 * so each label sits at the version that was in office on 1 January.
 */
function setupTicks(last) {
  const indexInOffice = (year) => {
    const day = `${year}-01-01`;
    let found = 0;
    base.versions.forEach((v, i) => {
      if (v.start <= day) found = i;
    });
    return found;
  };
  const ticks = [
    { label: base.versions[0].start.slice(0, 4), index: 0, edge: "start" },
    ...[1900, 1950, 2000].map((y) => ({ label: String(y), index: indexInOffice(y) })),
  ];
  $("nav-ticks").replaceChildren(
    ...ticks.map((tick) => {
      const span = el("span", tick.edge ? `tick tick-${tick.edge}` : "tick", tick.label);
      // The CSS turns --at (0..1) into a position that follows the thumb.
      span.style.setProperty("--at", tick.index / last);
      return span;
    })
  );
}

/**
 * One section per comparison: title and score, change, note (no data),
 * legend and two aligned 100 % bars (Council vs population). Built once;
 * update() fills them in.
 */
function setupComparisons() {
  const sections = base.comparisons.map((cmp) => {
    const section = el("section", "comparison");
    section.dataset.key = cmp.key;

    const head = el("div", "comparison-head");
    head.append(el("h3", null, cmp.title), el("p", "comparison-score"));
    const bars = el("div", "bars");
    bars.append(barRow("council"), barRow("population"));
    section.append(
      head,
      el("p", "comparison-note"),
      el("ul", "legend"),
      bars
    );
    return section;
  });
  $("comparisons").replaceChildren(...sections);
}

/** An empty bar row: name and values above, the bar below. */
function barRow(key) {
  const row = el("div", "bar-row");
  row.dataset.row = key;
  const head = el("div", "bar-head");
  head.append(el("span", "bar-name"), el("span", "bar-values"));
  row.append(head, el("div", "bar"));
  return row;
}

/** Show the shared tooltip above the point (x, y), `pad` px away, inside the viewport. */
function placeTooltip(tip, x, y, pad = 12) {
  tip.hidden = false;
  const { width, height } = tip.getBoundingClientRect();
  const left = Math.min(Math.max(pad, x - width / 2), window.innerWidth - width - pad);
  const top = y - height - pad < pad ? y + pad * 2 : y - height - pad;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

/**
 * The canton's name above a flag (cards of the Council and of the
 * candidates): on mouse hover, and on touch screens when the flag is
 * tapped (gone with the next tap or scroll). Uses the bars' tooltip.
 */
function setupFlagLabels() {
  const tip = $("tooltip");
  let shown = null;
  const show = (flag) => {
    shown = flag;
    tip.classList.add("is-compact");
    tip.replaceChildren(el("span", "tooltip-label", flag.dataset.canton));
    const r = flag.getBoundingClientRect();
    placeTooltip(tip, r.left + r.width / 2, r.top, 6);
  };
  const hide = () => {
    if (!shown) return;
    shown = null;
    tip.hidden = true;
  };
  document.addEventListener("pointerover", (e) => {
    const flag = e.target.closest?.(".flag[data-canton]");
    if (flag && e.pointerType === "mouse") show(flag);
  });
  document.addEventListener("pointerout", (e) => {
    if (e.target.closest?.(".flag[data-canton]") && e.pointerType === "mouse") hide();
  });
  document.addEventListener("pointerdown", (e) => {
    const flag = e.target.closest?.(".flag[data-canton]");
    if (flag && e.pointerType !== "mouse") show(flag);
    else hide();
  });
  window.addEventListener("scroll", hide, { passive: true });
}

/** One shared tooltip for all bar segments; works on hover and keyboard focus. */
function setupTooltip() {
  const tip = $("tooltip");

  function show(seg, x, y) {
    tip.classList.remove("is-compact"); // set by the flags' label
    tip.replaceChildren(
      el("strong", null, seg.dataset.value),
      el("span", null, seg.dataset.label),
      el("span", "tooltip-detail", seg.dataset.detail)
    );
    const breakdown = breakdowns.get(seg);
    if (breakdown?.names) {
      // Council bar: the members of this group, in one line
      tip.append(el("span", "tooltip-names", breakdown.names.join(" · ")));
    } else if (breakdown) {
      // Grouped population share: one line per part, with its share
      const list = el("ul", "tooltip-breakdown");
      for (const item of breakdown.items) {
        const li = el("li");
        li.append(el("span", null, item.label), el("span", null, fmt.pct(item.share)));
        list.append(li);
      }
      tip.append(list);
      if (breakdown.note) tip.append(el("span", "tooltip-detail", breakdown.note));
    }
    placeTooltip(tip, x, y);
  }
  const hide = () => (tip.hidden = true);

  const bars = $("comparisons");
  bars.addEventListener("pointermove", (e) => {
    const seg = e.target.closest(".seg");
    seg ? show(seg, e.clientX, e.clientY) : hide();
  });
  bars.addEventListener("pointerleave", hide);
  bars.addEventListener("focusin", (e) => {
    const seg = e.target.closest(".seg");
    if (!seg) return;
    const r = seg.getBoundingClientRect();
    show(seg, r.left + r.width / 2, r.top);
  });
  bars.addEventListener("focusout", hide);
  window.addEventListener("scroll", hide, { passive: true });
}

// Update: runs on start and whenever `state` changes ---------------------------------

/**
 * Title of the navigator: the exact dates the version was in office,
 * "1. Apr. 2025 – heute", "1. Nov. 2017 – 31. Dez. 2018"; within one year
 * the year is given once: "1. Jan. – 12. Feb. 1920".
 */
function councilDates(v) {
  const c = v.version;
  // A date never breaks across lines (non-breaking spaces)
  const nbsp = (text) => text.replaceAll(" ", "\u00a0");
  const date = (iso) => nbsp(fmt.dateShort(iso));
  if (v.isCurrent) return t("councilPeriodCurrent", date(c.start));
  if (c.start === c.end) return date(c.start);
  const sameYear = c.start.slice(0, 4) === c.end.slice(0, 4);
  return t("councilPeriod", sameYear ? nbsp(fmt.dayMonthShort(c.start)) : date(c.start), date(c.end));
}

function updateNavigator(v) {
  const label = councilDates(v);
  $("nav-period").textContent = label;
  const range = $("nav-range");
  range.value = state.index;
  range.setAttribute("aria-valuetext", label);
  $("nav-prev").disabled = state.index === 0;
  $("nav-next").disabled = state.index === base.versions.length - 1;
}

/** Coloured square with initials; used when there is no portrait. */
function initialsAvatar(m) {
  const avatar = el("span", `avatar avatar-${m.gender}`, initials(m.name));
  avatar.setAttribute("aria-hidden", "true");
  return avatar;
}

/**
 * Portrait photo, falling back to the initials if the image can't load.
 * `deferred`: the address is kept in data-src until the photo is shown
 * (choiceTable sets it for the rows on the current page), so a table with
 * 246 rows downloads only the photos of the rows shown.
 */
function portrait(m, { deferred = false } = {}) {
  if (!m.portrait) return initialsAvatar(m);
  const img = el("img", "portrait");
  if (deferred) img.dataset.src = m.portrait.image;
  else img.src = m.portrait.image;
  img.alt = ""; // decorative: the name is right next to it
  img.decoding = "async";
  img.addEventListener("error", () => img.replaceWith(initialsAvatar(m)));
  return img;
}

/**
 * The canton's flag (img/flags/ZH.svg, scripts/fetch_flags.py), shown
 * instead of its code. Its name ("Zürich") appears in a label on hover
 * (setupFlagLabels); screen readers read the alt text "Kanton Zürich".
 */
function cantonFlag(code, canton) {
  const img = el("img", "flag");
  img.src = `img/flags/${code}.svg`;
  img.alt = t("cantonFlag", canton ?? code);
  img.dataset.canton = canton ?? code;
  img.decoding = "async";
  img.addEventListener("error", () => img.replaceWith(code)); // fallback: "ZH"
  return img;
}

/**
 * "[flag] SVP": canton (flag) and party of a card. A person put together
 * by the user has no canton, only a Grossregion: "Genferseeregion · SVP".
 */
function metaLine(tag, className, partyText, m) {
  const line = el(tag, className);
  if (m.cantonCode) line.append(cantonFlag(m.cantonCode, m.canton), partyText);
  else line.append(`${base.comparisons.find((c) => c.key === "region").choiceLabel(m.region)} · ${partyText}`);
  return line;
}

/** A small text button that triggers an action on a member's card. */
function cardButton(action, number, text, className = "link-button") {
  const button = el("button", className, text);
  button.type = "button";
  button.dataset.action = action;
  button.dataset.number = number;
  return button;
}

/**
 * The member's party on `day`, as named at the time and shortened
 * ("FDP.Die Liberalen" -> "FDP"; "SVP / BDP" -> the one that applied).
 */
function partyName(m, day) {
  const names = m.party.split(" / ");
  const i = m.parties.findLastIndex((p) => !p.from || p.from <= day);
  return t("partyName", names[Math.max(i, 0)] ?? names[0]);
}

/**
 * Only a member of today's Council who has announced their resignation
 * can be replaced ("Ersetzen"): in data/all_federal_councillors.csv they
 * have a left_office_date in the future. Once that day has passed, they
 * are no longer in today's Council.
 */
function canReplace(m, v) {
  return v.isCurrent && !m.isNew && Boolean(m.leftOfficeDate) && m.leftOfficeDate > base.today;
}

/**
 * One card per member: portrait, name, "party · canton" (the canton's
 * flag), and for a member who is leaving a button to replace them. A
 * person created by the user shows their party and canton (from the list,
 * with their portrait) or Grossregion (put together, or the best profile).
 */
function memberCard(m, v) {
  const day = v.version.day;
  const li = el("li", m.isNew ? "member is-new" : "member");
  const body = el("div", "member-body");
  const actions = el("p", "member-actions");

  if (m.isNew) {
    const avatar = m.fromList
      ? portrait(m)
      : el("span", `avatar avatar-${m.gender} avatar-new`, t("newShort"));
    avatar.setAttribute("aria-hidden", "true");
    const party = base.comparisons.find((c) => c.key === "party");
    body.append(
      el("p", "member-name", m.name),
      metaLine("p", "member-meta", m.partyLabel ?? party.choiceLabel(m.parties[0].party), m),
      el("p", "member-meta", t("insteadOf", m.replaces.name))
    );
    actions.append(
      cardButton("edit", m.number, t("editButton")),
      cardButton("undo", m.number, t("undoButton"))
    );
    li.append(avatar, body);
  } else {
    body.append(
      el("p", "member-name", m.name),
      metaLine("p", "member-meta", partyName(m, day), m)
    );
    // A member who is leaving: highlighted, the day they leave, a clear button
    if (canReplace(m, v)) {
      li.classList.add("is-leaving");
      body.append(el("p", "member-meta", t("leavingOn", fmt.dateShort(m.leftOfficeDate))));
      actions.append(cardButton("replace", m.number, t("replaceButton"), "button button-small"));
    }
    li.append(portrait(m), body);
  }
  if (actions.children.length) body.append(actions);
  return li;
}

/** The members of the shown version, by seniority. */
function updateCouncil(v) {
  $("council-list").replaceChildren(...v.members.map((m) => memberCard(m, v)));

  // Safety net: if today has an empty seat, the CSV may be out of date
  // (e.g. a successor is missing). Shown with the latest version.
  const isLatest = state.index === base.versions.length - 1;
  const warning = $("council-warning");
  warning.hidden = !(isLatest && base.currentIndex === -1);
  warning.textContent = t("councilWarning");
}

/**
 * Fill one bar row: name, values, and one segment per category. Segments
 * are reused when the categories stay the same, so CSS can animate their
 * widths; flex-grow = share, so the 2px gaps never push past 100 %.
 */
function updateBarRow(row, cmp, name, shares, detailFor, breakdownFor = () => null) {
  row.querySelector(".bar-name").textContent = name;
  row.querySelector(".bar-values").textContent = Object.keys(shares)
    .filter((c) => shares[c] > 0)
    .map((c) => `${cmp.label(c)} ${fmt.pct(shares[c])}`)
    .join(" · ");

  const bar = row.querySelector(".bar");
  const keys = Object.keys(shares);
  if ([...bar.children].map((s) => s.dataset.category).join() !== keys.join()) {
    bar.replaceChildren(
      ...keys.map((c) => {
        const seg = el("div", "seg");
        seg.dataset.category = c;
        seg.tabIndex = 0;
        seg.style.background = cmp.color(c);
        return seg;
      })
    );
  }
  for (const seg of bar.children) {
    const c = seg.dataset.category;
    seg.hidden = shares[c] === 0;
    seg.style.flexGrow = shares[c];
    seg.dataset.value = fmt.pct(shares[c]);
    seg.dataset.label = `${cmp.longLabel?.(c) ?? cmp.label(c)} · ${name}`;
    seg.dataset.detail = detailFor(c);
    seg.setAttribute("aria-label", `${seg.dataset.label}: ${seg.dataset.value} ${seg.dataset.detail}`);
    breakdowns.set(seg, breakdownFor(c));
  }
}

// Shown in a segment's tooltip: the Council members of that group
// ({ names }), or what a grouped population share contains
// ({ items: [{label, share}], note }); null for nothing
const breakdowns = new WeakMap();

/**
 * Split a grouped category's share among its members, in proportion to
 * their weights (votes, people), largest first. The parts add up exactly
 * to the share shown for the category.
 */
function splitShare(share, items, note) {
  if (!items?.length) return null;
  const total = items.reduce((a, x) => a + x.weight, 0);
  return {
    items: items
      .map((x) => ({ label: x.label, share: (share * x.weight) / total }))
      .sort((a, b) => b.share - a.share),
    note,
  };
}

/** Legend: coloured key + label for each category. */
function updateLegend(list, cmp, categories) {
  list.replaceChildren(
    ...categories.map((c) => {
      const li = el("li");
      const key = el("span", "key");
      key.style.background = cmp.color(c);
      li.append(key, document.createTextNode(cmp.label(c)));
      return li;
    })
  );
}

/**
 * Animate numbers from their current value to a new one (0..1). Each
 * counter keeps its own state, so several numbers can move at once.
 * `digits`: decimals shown ("73 %" with 0, "78.3 %" with 1).
 */
function counter(nodes, digits = 1) {
  let shown = null; // the value currently displayed (mid-animation too)
  let frame = 0;
  const paint = (value) => {
    for (const n of nodes) n.textContent = value === null ? "–" : fmt.pct(value, digits);
  };
  return (to) => {
    cancelAnimationFrame(frame);
    const from = shown;
    if (from === null || to === null || from === to || prefersReducedMotion()) {
      shown = to;
      paint(to);
      return;
    }
    const duration = 450; // ms
    let start = null;
    const step = (now) => {
      // Measure time with the frame timestamps only (the first frame is the
      // start); mixing them with performance.now() can give negative progress.
      start ??= now;
      const k = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - k, 3); // ease-out
      shown = from + (to - from) * eased;
      paint(shown);
      if (k < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  };
}
const counters = {}; // created on first use: "overall", "gender", …

function updateComparisons(v) {
  // Overall score
  // The big overall score in whole percent (also in the navigator)
  counters.overall ??= counter([$("score-value"), $("nav-score")], 0);
  counters.overall(v.overall);
  const included = v.results.filter((r) => r.available).map((r) =>
    base.comparisons.find((c) => c.key === r.key).title
  );
  $("score-caption").textContent = t("overallCaption", included);

  const period = periodLabel(v.version, v.isCurrent);
  // One section per comparison
  const councilName = t(v.isModified ? "compareCouncilModified" : "compareCouncil", period);
  for (const [k, r] of v.results.entries()) {
    const cmp = base.comparisons[k];
    const section = document.querySelector(`.comparison[data-key="${cmp.key}"]`);
    counters[cmp.key] ??= counter([section.querySelector(".comparison-score")]);
    counters[cmp.key](r.available ? r.score : null);
    section.querySelector(".comparison-note").textContent = r.available ? "" : cmp.noData();
    section.classList.toggle("is-unavailable", !r.available);
    if (!r.available) continue;

    updateLegend(section.querySelector(".legend"), cmp, r.categories);
    const [councilRow, populationRow] = section.querySelectorAll(".bar-row");
    // Council bar: hovering a part lists the members in it. In the age
    // comparison with their age on the day this version is measured.
    const memberLabel = (m) => {
      const name = m.isNew && !m.fromList ? t("newShort") : lastName(m.name);
      return cmp.key === "age" ? `${name} (${ageOn(m.birthDate, v.version.day)})` : name;
    };
    updateBarRow(
      councilRow,
      cmp,
      councilName,
      only(r.p, r.categories),
      () => "",
      (c) => ({ names: r.groups[c].map(memberLabel) })
    );
    updateBarRow(
      populationRow,
      cmp,
      r.pop.label,
      only(r.q, r.categories),
      (c) => (r.pop.persons ? t("tooltipPersons", fmt.int(r.pop.persons[c])) : ""),
      (c) => splitShare(r.q[c], r.pop.breakdown?.[c], r.pop.breakdownNote)
    );
  }

  // Screen readers: announce the final result once (not every animation frame)
  $("score-status").textContent = `${t("scoreTitle")}: ${v.overall === null ? "–" : fmt.pct(v.overall, 0)}`;
}

// History: all scores over time --------------------------------------------------

let history; // periods and series for the chart, built once in setupHistory()
let historyChart; // the drawn chart: historyChart.highlight(key)
let historyPreview = null; // line under the mouse in the legend

/**
 * Build the data of the history chart (the real Councils, without the
 * user's replacements) and its legend. The chart itself is drawn by
 * renderHistory().
 */
function setupHistory() {
  const versions = base.versions;
  const endOfToday = Date.parse(base.today) + 24 * 3600 * 1000;
  const periods = versions.map((v, i) => ({
    start: Date.parse(v.start),
    end: i < versions.length - 1 ? Date.parse(versions[i + 1].start) : endOfToday,
  }));

  // One line per comparison, plus the overall score (black, strong, on top)
  const colors = {
    gender: "var(--blue)",
    party: "var(--orange)",
    language: "var(--aqua)",
    age: "var(--amber)",
    region: "var(--blue-dark)", // all pairs of line colours checked for colour-blind separation
  };
  const lines = [
    { key: "overall", label: t("historyOverall"), color: "var(--ink)", primary: true, values: versions.map((v) => v.overall) },
    ...base.comparisons.map((cmp, k) => ({
      key: cmp.key,
      label: cmp.title,
      color: colors[cmp.key],
      values: versions.map((v) => (v.results[k].available ? v.results[k].score : null)),
    })),
  ];
  // Drawn bottom to top: the tooltip lists them top to bottom (overall first)
  history = { periods, series: [...lines].reverse() };

  // Legend: one button per line. Hovering it with the mouse previews that
  // line in the chart; clicking (tapping) keeps it emphasized until it is
  // clicked again.
  const legend = $("history-legend");
  legend.setAttribute("aria-label", t("historyLegendLabel"));
  legend.replaceChildren(
    ...lines.map((s) => {
      const button = el("button", "legend-button");
      button.type = "button";
      button.dataset.series = s.key;
      button.setAttribute("aria-pressed", "false");
      const key = el("span", "key-line");
      key.style.setProperty("--series-color", s.color);
      if (s.primary) key.classList.add("key-line-strong");
      button.append(key, document.createTextNode(s.label));
      button.addEventListener("pointerenter", (e) => {
        if (e.pointerType === "mouse") previewHistory(s.key);
      });
      button.addEventListener("pointerleave", (e) => {
        if (e.pointerType === "mouse") previewHistory(null);
      });
      button.addEventListener("click", () => {
        state.historyFocus = state.historyFocus === s.key ? null : s.key;
        highlightHistory();
        track("history_focus", { series: s.key, action: state.historyFocus ? "pin" : "unpin" });
      });
      const li = el("li");
      li.append(button);
      return li;
    })
  );

  // Redraw when the available width changes (window resized, phone rotated)
  let frame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(renderHistory);
  }).observe($("history-chart"));
}

/** Draw the history chart (redrawn on every update; it is small). */
function renderHistory() {
  if (!history) return;
  historyChart = drawStepChart($("history-chart"), {
    ...history,
    selected: state.index,
    focus: historyPreview ?? state.historyFocus,
    describe: (i) => t("compareCouncil", periodLabel(base.versions[i], i === base.currentIndex)),
    format: (v) => fmt.pct(v),
    onSelect: (i) => goTo(i, "chart"),
    label: t("historyChartLabel"),
  });
  highlightHistory();
}

/** The legend entry under the mouse previews its line (null: back to the pinned one). */
function previewHistory(key) {
  historyPreview = key;
  highlightHistory();
}

/**
 * Emphasize one line in the history chart: the legend entry under the
 * mouse, else the pinned one, else none (then the chart emphasizes the line
 * closest to the pointer). The legend shows the same: the pinned entry is
 * pressed, the others are muted while a line is emphasized.
 */
function highlightHistory() {
  const key = historyPreview ?? state.historyFocus;
  historyChart?.highlight(key);
  for (const button of $("history-legend").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.series === state.historyFocus));
    button.classList.toggle("is-muted", key !== null && button.dataset.series !== key);
  }
}

// Replacing a member ------------------------------------------------------------

/**
 * Buttons on the cards: replace, edit, undo.
 * One listener for the whole panel, since the cards are rebuilt often.
 */
function setupReplacements() {
  $("council-panel").addEventListener("click", (e) => {
    const button = e.target.closest("button[data-action]");
    if (!button) return;
    const number = Number(button.dataset.number);
    const changes = (state.replacements[state.index] ??= {});
    switch (button.dataset.action) {
      case "replace":
      case "edit":
        openEditor(number);
        track(button.dataset.action === "replace" ? "replace_open" : "replace_edit", {
          ...seatParams(number),
          ...(button.dataset.action === "replace" && { method: "card" }),
        });
        break;
      case "undo":
        track("replace_undo", seatParams(number));
        delete changes[number];
        if (state.editing === number) closeEditor({ refocus: false });
        update();
        break;
    }
  });
  $("editor").addEventListener("keydown", (e) => {
    if (e.key === "Escape") finishEditing("escape");
  });
}

/**
 * Open the editor for member `number`. The new person starts with the
 * replaced member's profile, so nothing changes until the user picks
 * something different.
 */
function openEditor(number, { toTop = false } = {}) {
  const c = base.versions[state.index];
  const m = c.members.find((x) => x.number === number);
  const party = base.comparisons.find((x) => x.key === "party");
  const changes = (state.replacements[state.index] ??= {});
  if (!changes[number]) {
    changes[number] = {
      mode: "custom",
      gender: m.gender,
      party: party.choices(c.day) ? partyOn(m, c.day) : null,
      language: m.language,
      age: ageOn(m.birthDate, c.day),
    };
    // The replaced member's canton (its Grossregion; its language if theirs isn't spoken there)
    setCanton(changes[number], m.cantonCode);
  }
  state.editing = number;
  renderEditor();
  update();

  const editor = $("editor");
  editor.hidden = false;
  const behavior = prefersReducedMotion() ? "auto" : "smooth";
  if (toTop) {
    // From the box, the intro or a link: the editor's top just below the navigator
    const top = editor.getBoundingClientRect().top + window.scrollY - $("panel-head").offsetHeight - 16;
    window.scrollTo({ top, behavior });
  } else {
    editor.scrollIntoView({ block: "nearest", behavior });
  }
  editor.querySelector('.mode-button[aria-pressed="true"]')?.focus({ preventScroll: true });
}

/**
 * The call to action above the cards: for each member of today's Council
 * who has announced their resignation and is not replaced yet, "Guy
 * Parmelin tritt am 31. Dezember 2026 zurück. Bestimme, wer ihn ersetzt …"
 * and a button that opens the editor. Hidden while the editor is open.
 */
function updateCallToAction(v) {
  const box = $("replace-cta");
  const changes = state.replacements[state.index] ?? {};
  const leaving = v.members.filter((m) => canReplace(m, v) && !changes[m.number]);
  box.hidden = !leaving.length || state.editing !== null;
  box.replaceChildren(
    ...leaving.map((m) => {
      const item = el("div", "replace-cta-item");
      const text = el("div", "replace-cta-text");
      text.append(
        el("p", "replace-cta-title", t("ctaTitle", m.name, fmt.date(m.leftOfficeDate))),
        el("p", "replace-cta-question", t("ctaQuestion", m.gender))
      );
      const button = el("button", "button replace-cta-button");
      button.type = "button";
      button.append(t("replaceButton"));
      button.insertAdjacentHTML(
        "beforeend",
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg>'
      );
      button.addEventListener("click", () => openReplacement("cta", m.number));
      item.append(portrait(m), text, button);
      return item;
    })
  );
}

/**
 * Open the editor for a member of today's Council who is leaving: from the
 * box above the cards, the intro text ("Jetzt Guy Parmelin ersetzen") or a
 * link to bundesrat.fyi/#ersetzen. Shows today's Council first if another
 * one is shown; a member already replaced opens with their replacement.
 */
function openReplacement(method, number = null) {
  if (base.currentIndex < 0) return;
  if (state.index !== base.currentIndex) goTo(base.currentIndex);
  const v = computeView();
  const m = number !== null
    ? v.version.members.find((x) => x.number === number)
    : v.version.members.find((x) => canReplace(x, v));
  if (!m) {
    $("council-panel").scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth" });
    return;
  }
  openEditor(m.number, { toTop: true });
  track("replace_open", { ...seatParams(m.number), method });
}

/**
 * The user closes the editor ("Fertig" or Escape): report the new person
 * and what they change in the overall score, then close.
 */
function finishEditing(method) {
  if (state.editing === null) return;
  const v = computeView();
  const change = Math.round((v.overall - v.version.overall) * 1000) / 10; // percentage points
  track("replace_done", { method, ...seatParams(state.editing), ...profileParams(currentChoice()), score_change: change });
  closeEditor();
}

function closeEditor({ refocus = true } = {}) {
  const number = state.editing;
  if (number === null) return;
  state.editing = null;
  $("editor").hidden = true;
  updateCallToAction(computeView()); // the box above the cards may show again
  // Back to the card's "Bearbeiten" button (or "Ersetzen" after an undo)
  if (refocus) document.querySelector(`#council-list button[data-number="${number}"]`)?.focus();
}

/**
 * One group of options (gender, party, language) as radio "chips".
 * `only`: offer just these options (the languages of the chosen canton).
 */
function chipField(cmp, choice, day, only = null) {
  const fieldset = el("fieldset", "editor-field");
  fieldset.append(el("legend", null, cmp.title));
  let options = only ?? cmp.choices(day);
  if (!options) {
    fieldset.append(el("p", "editor-note", t("editorNoParty")));
    return fieldset;
  }
  // The replaced member's own party may be missing from the list (e.g. a
  // party that no longer runs); offer it anyway.
  if (!options.includes(choice[cmp.key])) options = [choice[cmp.key], ...options];

  const chips = el("div", "chips");
  for (const option of options) {
    const label = el("label", "chip");
    const input = el("input");
    input.type = "radio";
    input.name = `editor-${cmp.key}`;
    input.value = option;
    input.checked = choice[cmp.key] === option;
    input.addEventListener("change", () => {
      choice[cmp.key] = option;
      makeCustom(choice);
      update();
      track("replace_field", { field: cmp.key, choice: option });
    });
    const text = el("span");
    const key = el("span", "key");
    key.style.background = cmp.color(option);
    text.append(key, document.createTextNode(cmp.choiceLabel(option)));
    label.append(input, text);
    chips.append(label);
  }
  fieldset.append(chips);
  return fieldset;
}

/** Age: a slider from 18 (minimum age for the Federal Council) to 90. */
function ageField(choice) {
  const field = el("div", "editor-field");
  const id = "editor-age";
  const label = el("label", "editor-label", t("compareAge"));
  label.htmlFor = id;
  const value = el("output", "editor-age-value", t("ageYears", choice.age));
  value.htmlFor = id;
  const range = el("input", "range");
  range.type = "range";
  range.id = id;
  range.min = 18;
  range.max = 90;
  range.value = choice.age;
  range.addEventListener("input", () => {
    choice.age = Number(range.value);
    value.textContent = t("ageYears", choice.age);
    makeCustom(choice);
    update();
  });
  range.addEventListener("change", () => track("replace_field", { field: "age", choice: String(choice.age) }));
  const head = el("div", "editor-age-head");
  head.append(label, value);
  field.append(head, range);
  return field;
}

/** The choice being edited (the profile of the new person). */
function currentChoice() {
  return state.replacements[state.index][state.editing];
}

/** Once the user changes a field, the person is their own creation. */
function makeCustom(choice) {
  if (choice.mode === "custom") return;
  choice.mode = "custom";
  delete choice.name;
  delete choice.personId;
  delete choice.parliamentarianId;
  delete choice.variant; // the canton stays: it is part of the profile
  for (const button of $("editor").querySelectorAll(".mode-button")) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === "custom"));
  }
}

/**
 * The four ways to replace a member: put a person together, an official
 * candidate, a member of parliament, or the best possible profile.
 */
function modeSwitch(choice) {
  const group = el("div", "modes");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", t("modeLabel"));
  for (const mode of ["custom", "list", "parliament", "best"]) {
    const button = el("button", "mode-button", t(`mode_${mode}`));
    button.type = "button";
    button.dataset.mode = mode;
    button.setAttribute("aria-pressed", String(choice.mode === mode));
    button.addEventListener("click", () => setMode(mode));
    group.append(button);
  }
  return group;
}

function setMode(mode) {
  const choice = currentChoice();
  if (mode === "best") {
    // The first of the best profiles; the others are shown next to it
    if (choice.mode === "best") return;
    applyBest(choice, 0);
    track("replace_mode", { mode, variant: 1, variants: choice.variants, ...profileParams(choice) });
  } else if (mode === "custom") {
    makeCustom(choice);
  } else {
    choice.mode = mode; // "list" or "parliament": the profile stays until a person is picked
  }
  if (mode !== "best") track("replace_mode", { mode });
  renderEditor();
  update();
  $("editor").querySelector(`.mode-button[data-mode="${mode}"]`)?.focus();
}

/**
 * Every profile for this seat (gender × party × canton × age group; in a
 * canton with several languages, each of them) that
 * gives the highest overall score, with the other members as they are
 * (including the user's other replacements). Ages: the middle of each group.
 */
function bestProfiles() {
  const c = base.versions[state.index];
  const day = c.day;
  const changes = state.replacements[state.index] ?? {};
  const seat = c.members.find((m) => m.number === state.editing);
  const others = c.members.filter((m) => m !== seat).map((m) =>
    changes[m.number] ? newMember(m, changes[m.number], day) : m
  );

  const byKey = Object.fromEntries(base.comparisons.map((cmp) => [cmp.key, cmp]));
  const ages = base.ageGroups.map((g) => (g.max === null ? g.min + 5 : Math.round((g.min + g.max) / 2)));
  const parties = byKey.party.choices(day) ?? [null]; // before 1919: keep the party

  let best = -Infinity;
  let profiles = [];
  for (const gender of byKey.gender.choices(day))
    for (const party of parties)
      for (const canton of base.cantons)
        for (const language of canton.languages)
          for (const age of ages) {
            const profile = { gender, party, language, age, region: canton.region, cantonCode: canton.code };
            const members = [...others, newMember(seat, profile, day)];
            const score = average(base.comparisons.map((cmp) => evaluate(cmp, members, day)));
            if (score > best + 1e-9) {
              best = score;
              profiles = [profile];
            } else if (Math.abs(score - best) <= 1e-9) {
              profiles.push(profile);
            }
          }
  return profiles;
}

function applyBest(choice, variant) {
  const profiles = bestProfiles();
  const k = variant % profiles.length;
  delete choice.name;
  delete choice.personId;
  delete choice.parliamentarianId;
  Object.assign(choice, profiles[k], { mode: "best", variant: k, variants: profiles.length }); // with its canton
}

/**
 * Mode "Selbst zusammenstellen": gender, canton, party, age. The canton
 * gives the Grossregion and the language; for a canton with several
 * languages (Bern, Freiburg, Wallis, Graubünden) the language can be
 * chosen among them.
 */
function customPanel(choice, day) {
  const fields = el("div", "editor-fields");
  const byKey = Object.fromEntries(base.comparisons.map((cmp) => [cmp.key, cmp]));
  // The language field: only for a canton with several languages
  const languageSlot = el("div", "editor-slot");
  const showLanguages = () => {
    const languages = cantonOf(choice.cantonCode)?.languages ?? [];
    languageSlot.replaceChildren(...(languages.length > 1 ? [chipField(byKey.language, choice, day, languages)] : []));
  };
  fields.append(
    el("p", "editor-note", t("customIntro")),
    chipField(byKey.gender, choice, day),
    cantonField(choice, showLanguages),
    languageSlot, // right after the canton it depends on
    chipField(byKey.party, choice, day),
    ageField(choice)
  );
  showLanguages();
  return fields;
}

/**
 * The canton, as a list to choose from (alphabetical), with its flag next
 * to it. Changing it sets the Grossregion and, if needed, the language.
 */
function cantonField(choice, onChange) {
  const field = el("div", "editor-field");
  const id = "editor-canton";
  const label = el("label", "editor-label", t("editorCanton"));
  label.htmlFor = id;
  const select = el("select", "canton-select");
  select.id = id;
  const cantons = [...base.cantons].sort((a, b) => a.name.localeCompare(b.name, "de"));
  for (const canton of cantons) {
    const option = el("option", null, canton.name);
    option.value = canton.code;
    option.selected = canton.code === choice.cantonCode;
    select.append(option);
  }
  const row = el("div", "canton-row");
  const flagSlot = el("span", "canton-flag");
  const showFlag = () => {
    const canton = cantonOf(choice.cantonCode);
    const flag = cantonFlag(canton.code, canton.name);
    delete flag.dataset.canton; // no hover label: the list next to it names the canton
    flagSlot.replaceChildren(flag);
  };
  select.addEventListener("change", () => {
    setCanton(choice, select.value);
    makeCustom(choice);
    showFlag();
    onChange();
    update();
    track("replace_field", { field: "canton", choice: select.value });
  });
  showFlag();
  row.append(flagSlot, select);
  field.append(label, row);
  return field;
}

/**
 * The overall score with `choice` in the seat being replaced (the other
 * members as they are, including the user's other replacements), as the
 * change against the real Council.
 */
function seatChange(choice, day) {
  const c = base.versions[state.index];
  const changes = state.replacements[state.index] ?? {};
  const seat = c.members.find((m) => m.number === state.editing);
  const members = c.members.map((m) =>
    m === seat ? newMember(m, choice, day) : changes[m.number] ? newMember(m, changes[m.number], day) : m
  );
  return average(base.comparisons.map((cmp) => evaluate(cmp, members, day))) - c.overall;
}

/** The profile of a named person (official candidate or member of parliament) in the seat. */
function personChoice(person, day, hasParties, mode, idKey) {
  return {
    mode,
    [idKey]: person.id,
    name: person.name,
    gender: person.gender,
    party: hasParties ? person.party : null,
    language: person.language,
    region: person.region,
    cantonCode: person.cantonCode,
    age: ageOn(person.birthDate, day),
  };
}

/** Rows per page in the tables of the editor */
const TABLE_PAGE = 10;

/** "Barandún" -> "barandun": for comparing names when searching */
const searchable = (text) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/**
 * A table to choose from in the editor (official candidates, members of
 * parliament, best profiles). Each row: a small picture and the name, the
 * `columns` in between, and the change in the overall score. Sorted by the
 * change, highest first; the header of that column switches the order. A
 * click anywhere on a row chooses it (each row has a radio button for the
 * keyboard). Long tables are split into pages of `TABLE_PAGE` rows.
 *
 *   columns: [{ label, className }]             the columns in between
 *   rows:    [{ id, name, suffix, picture, cells, meta, change, choose }]
 *            suffix (optional): shown after the name, not bold ("Nationalrätin")
 *   search:  the name header is a search field ("Suchen") that filters the
 *            rows by name as you type (capitals and accents don't matter)
 *            cells: one per column; meta: the same as one line under the
 *            name (phones show only name and change); choose(rank): the
 *            row was chosen
 */
function choiceTable({ label, group, mode, nameLabel, columns, rows, selectedId, search = false }) {
  const fieldset = el("fieldset", "editor-field");
  fieldset.append(el("legend", "visually-hidden", label));

  // Header: name, the columns, the change (a button that sorts)
  const headRow = el("tr");
  const th = (text, className) => {
    const cell = el("th", className, text);
    cell.scope = "col";
    headRow.append(cell);
    return cell;
  };
  const nameHead = th(search ? undefined : nameLabel, "col-name");
  let query = "";
  if (search) {
    // "🔍 Suchen" instead of "Name": filters the rows as you type
    const field = el("label", "table-search");
    field.insertAdjacentHTML(
      "beforeend",
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/></svg>'
    );
    const input = el("input");
    input.type = "search";
    input.placeholder = t("tableSearch");
    input.setAttribute("aria-label", t("tableSearchLabel"));
    input.autocomplete = "off";
    input.spellcheck = false;
    // A black × clears the field; shown whenever it has text (the
    // browser's own × only shows on hover and can't be styled reliably)
    const clear = el("button", "search-clear");
    clear.type = "button";
    clear.hidden = true;
    clear.setAttribute("aria-label", t("tableSearchClear"));
    clear.insertAdjacentHTML(
      "beforeend",
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>'
    );
    input.addEventListener("input", () => {
      query = searchable(input.value.trim());
      clear.hidden = input.value === "";
      page = 0;
      render();
      if (query) trackOnce("table_search", { mode }); // once per page view; never what was typed
    });
    clear.addEventListener("click", () => {
      input.value = "";
      input.dispatchEvent(new Event("input"));
      input.focus();
    });
    field.append(input, clear);
    nameHead.append(field);
  }
  for (const col of columns) th(col.label, col.className);
  const changeHead = th(undefined, "col-change");
  const sort = el("button", "sort-button");
  sort.type = "button";
  sort.append(el("span", null, t("tableChange")));
  sort.insertAdjacentHTML(
    "beforeend",
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"/></svg>'
  );
  changeHead.append(sort);
  const head = el("thead");
  head.append(headRow);

  // One row per choice (built once; sorting and paging only move and hide them)
  const body = el("tbody");
  const items = rows.map((row) => {
    const tr = el("tr");
    const input = el("input", "row-input");
    input.type = "radio";
    input.name = group;
    input.value = row.id;
    input.checked = row.id === selectedId;
    input.addEventListener("change", () => row.choose(order.indexOf(item) + 1));
    const text = el("span", "row-text");
    const meta = el("span", "row-meta");
    meta.setAttribute("aria-hidden", "true"); // the columns say the same
    meta.append(...row.meta);
    const title = el("span", "row-title", row.name);
    if (row.suffix) title.append(" ", el("span", "row-suffix", row.suffix));
    text.append(title, meta);
    const name = el("label", "row-name");
    name.append(input, row.picture, text);
    const nameCell = el("td", "col-name");
    nameCell.append(name);
    tr.append(nameCell);
    columns.forEach((col, i) => {
      const cell = el("td", col.className);
      cell.append(row.cells[i]);
      tr.append(cell);
    });
    tr.append(el("td", "col-change", signedPoints(row.change)));
    // The whole row chooses (the name cell is a label already)
    tr.addEventListener("click", (e) => {
      if (!e.target.closest("label")) input.click();
    });
    const item = { row, tr };
    return item;
  });

  let descending = true;
  let order = []; // every row, sorted
  let page = 0;
  let pages = Math.ceil(items.length / TABLE_PAGE);

  // Shown when a search finds nobody
  const empty = el("tr", "table-empty");
  const emptyCell = el("td");
  emptyCell.colSpan = columns.length + 2;
  empty.append(emptyCell);

  // Pages: ‹ Seite 2 von 25 › (only for more than one page)
  const pager = el("nav", "pager");
  pager.setAttribute("aria-label", t("tablePages"));
  const arrow = (path, labelKey) => {
    const button = el("button", "nav-btn pager-btn");
    button.type = "button";
    button.setAttribute("aria-label", t(labelKey));
    button.insertAdjacentHTML("beforeend", `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`);
    return button;
  };
  const prev = arrow("M15 5l-7 7 7 7", "tablePrev");
  const next = arrow("M9 5l7 7-7 7", "tableNext");
  const status = el("span", "pager-status");
  status.setAttribute("aria-live", "polite");
  pager.append(prev, status, next);

  function render() {
    order = [...items].sort((a, b) =>
      (descending ? b.row.change - a.row.change : a.row.change - b.row.change) ||
      a.row.name.localeCompare(b.row.name)
    );
    // A search keeps the rows whose name contains it; pages count only those
    const matches = query ? order.filter((item) => searchable(item.row.name).includes(query)) : order;
    pages = Math.max(1, Math.ceil(matches.length / TABLE_PAGE));
    page = Math.min(page, pages - 1);
    emptyCell.textContent = t("tableNoMatch");
    body.replaceChildren(...order.map((item) => item.tr), ...(matches.length ? [] : [empty]));
    for (const item of order) item.tr.hidden = true;
    matches.forEach((item, i) => {
      item.tr.hidden = Math.floor(i / TABLE_PAGE) !== page;
      // Photos load once their row is shown
      if (!item.tr.hidden) {
        for (const img of item.tr.querySelectorAll("img[data-src]")) {
          img.src = img.dataset.src;
          delete img.dataset.src;
        }
      }
    });
    status.textContent = t("tablePage", page + 1, pages);
    prev.disabled = page === 0;
    next.disabled = page === pages - 1;
    pager.hidden = pages <= 1;
    changeHead.setAttribute("aria-sort", descending ? "descending" : "ascending");
    sort.classList.toggle("is-ascending", !descending);
    sort.setAttribute("aria-label", t(descending ? "tableSortAscending" : "tableSortDescending"));
  }

  // Start on the page with the chosen row
  descending = true;
  order = [...items].sort((a, b) => b.row.change - a.row.change || a.row.name.localeCompare(b.row.name));
  const chosen = order.findIndex((item) => item.row.id === selectedId);
  page = chosen > 0 ? Math.floor(chosen / TABLE_PAGE) : 0;

  sort.addEventListener("click", () => {
    descending = !descending;
    page = 0;
    render();
    track("table_sort", { mode, order: descending ? "descending" : "ascending" });
  });
  const turn = (step) => {
    page = Math.min(pages - 1, Math.max(0, page + step));
    render();
    track("table_page", { mode, page: page + 1 });
  };
  prev.addEventListener("click", () => turn(-1));
  next.addEventListener("click", () => turn(1));

  const table = el("table", "people-table");
  table.append(head, body);
  fieldset.append(table, pager);
  render();
  return fieldset;
}

/**
 * The columns and row of a named person: Kanton (flag) | Partei. The
 * chamber, for members of parliament, follows the name ("Léonore Porchet
 * Nationalrätin").
 */
function personRow(person, choice, day, onChoose) {
  const party = base.comparisons.find((cmp) => cmp.key === "party");
  const partyName = person.partyLabel ?? party.choiceLabel(person.party);
  return {
    id: person.id,
    name: person.name,
    suffix: person.chamber ? t("chamberMember", person.chamber, person.gender) : null,
    picture: portrait(person, { deferred: true }), // loaded once its row is shown
    cells: [cantonFlag(person.cantonCode, person.canton), partyName],
    meta: [cantonFlag(person.cantonCode, person.canton), partyName], // phones: under the name
    change: seatChange(choice, day),
    choose: (rank) => onChoose(choice, person, rank),
  };
}

const PERSON_COLUMNS = () => [
  { label: t("tableCanton"), className: "col-flag" },
  { label: t("tableParty"), className: "col-party" },
];

/**
 * Mode "Offizielle Kandidierende": the people from data/candidates.csv, as
 * a table sorted by the change in the overall score.
 */
function listPanel(choice, day) {
  const panel = el("div", "editor-fields");
  if (!base.candidates.length) {
    panel.append(el("p", "editor-note", t("listEmpty")));
    return panel;
  }
  // Only people who would have been adults at that time
  const people = base.candidates.filter((p) => ageOn(p.birthDate, day) >= 18);
  if (!people.length) {
    panel.append(el("p", "editor-note", t("listNoneEligible")));
    return panel;
  }
  const hasParties = Boolean(base.comparisons.find((cmp) => cmp.key === "party").choices(day));
  const seat = base.versions[state.index].members.find((m) => m.number === state.editing);
  panel.append(el("p", "editor-note", t("listIntro", people.length, partyName(seat, day), seat.name)));
  const onChoose = (profile, person) => {
    Object.assign(choice, profile);
    delete choice.parliamentarianId;
    delete choice.variant;
    update();
    track("candidate_select", { candidate: person.name, party: person.party });
  };
  panel.append(
    choiceTable({
      label: t("mode_list"),
      group: "editor-person",
      mode: "list",
      nameLabel: t("tableName"),
      columns: PERSON_COLUMNS(),
      rows: people.map((p) => personRow(p, personChoice(p, day, hasParties, "list", "personId"), day, onChoose)),
      selectedId: choice.personId,
    })
  );
  return panel;
}

/**
 * Mode "Weitere Politiker:innen": every member of the National
 * Council and the Council of States still in office, as a table sorted by
 * the change in the overall score (the best fits first), in pages.
 */
function parliamentPanel(choice, day) {
  const panel = el("div", "editor-fields");
  const people = base.parliamentarians.filter(
    (p) => (!p.leftOfficeDate || p.leftOfficeDate > day) && ageOn(p.birthDate, day) >= 18
  );
  if (!people.length) {
    panel.append(el("p", "editor-note", t("parliamentEmpty")));
    return panel;
  }
  panel.append(el("p", "editor-note", t("parliamentIntro", people.length)));
  const hasParties = Boolean(base.comparisons.find((cmp) => cmp.key === "party").choices(day));
  const onChoose = (profile, person, rank) => {
    Object.assign(choice, profile);
    delete choice.personId;
    delete choice.variant;
    update();
    track("parliamentarian_select", {
      parliamentarian: person.name,
      party: person.partyLabel,
      chamber: person.chamber,
      rank,
    });
  };
  panel.append(
    choiceTable({
      label: t("mode_parliament"),
      group: "editor-parliamentarian",
      mode: "parliament",
      nameLabel: t("tableName"),
      columns: PERSON_COLUMNS(),
      rows: people.map((p) =>
        personRow(p, personChoice(p, day, hasParties, "parliament", "parliamentarianId"), day, onChoose)
      ),
      selectedId: choice.parliamentarianId,
      search: true, // "Suchen" instead of "Name"
    })
  );
  return panel;
}

/**
 * Mode "Bestmögliche Person": every profile that raises the overall score
 * the most, as a table like the others: Profil ("Frau, 29 Jahre"; in a
 * canton with several languages followed by the language) | Kanton (flag) |
 * Partei | Änderung. Choosing a row makes it the new member.
 */
function bestPanel(choice) {
  const panel = el("div", "editor-fields");
  const day = base.versions[state.index].day;
  const profiles = bestProfiles();
  panel.append(el("p", "editor-note", t("bestIntro", profiles.length)));
  const byKey = Object.fromEntries(base.comparisons.map((cmp) => [cmp.key, cmp]));
  const change = seatChange(profiles[0], day); // the same for all of them

  const rows = profiles.map((profile, k) => {
    const canton = cantonOf(profile.cantonCode);
    const party = profile.party ? byKey.party.choiceLabel(profile.party) : "–";
    const avatar = el("span", `avatar avatar-${profile.gender} avatar-new`, t("newShort"));
    avatar.setAttribute("aria-hidden", "true");
    return {
      id: String(k),
      name: t("bestName", byKey.gender.choiceLabel(profile.gender), profile.age), // "Frau, 29 Jahre"
      // Bern, Freiburg, Wallis, Graubünden: which of the canton's languages
      suffix: canton.languages.length > 1 ? t(`languageName_${profile.language}`) : null,
      picture: avatar,
      cells: [cantonFlag(canton.code, canton.name), party],
      meta: [cantonFlag(canton.code, canton.name), party], // phones: under the name
      change,
      choose: () => {
        applyBest(choice, k);
        update();
        track("best_select", { variant: k + 1, variants: profiles.length, ...profileParams(choice) });
      },
    };
  });
  panel.append(
    choiceTable({
      label: t("mode_best"),
      group: "editor-best",
      mode: "best",
      nameLabel: t("tableProfile"),
      columns: [
        { label: t("tableCanton"), className: "col-flag" },
        { label: t("tableParty"), className: "col-party" },
      ],
      rows,
      selectedId: String(choice.variant),
    })
  );
  return panel;
}

/** (Re)build the editor for the member being replaced, in the current mode. */
function renderEditor() {
  const c = base.versions[state.index];
  const m = c.members.find((x) => x.number === state.editing);
  const choice = currentChoice();

  const title = el("h3", "editor-title", t("editorTitle", m.name));
  title.id = "editor-title";

  const panel =
    choice.mode === "list" ? listPanel(choice, c.day)
    : choice.mode === "parliament" ? parliamentPanel(choice, c.day)
    : choice.mode === "best" ? bestPanel(choice)
    : customPanel(choice, c.day);

  // Live result: overall score and each comparison, versus the real Council
  const result = el("div", "editor-result");
  result.setAttribute("aria-live", "polite");
  const score = el("p", "editor-score");
  score.id = "editor-score";
  const delta = el("p", "editor-delta");
  delta.id = "editor-delta";
  const list = el("ul", "editor-scores");
  list.id = "editor-scores";
  result.append(el("p", "editor-result-label", t("overallLabel")), score, delta, list);

  const done = el("button", "button", t("editorDone"));
  done.type = "button";
  done.addEventListener("click", () => finishEditing("button"));
  const actions = el("div", "editor-actions");
  actions.append(done);

  $("editor").replaceChildren(title, modeSwitch(choice), panel, result, actions);
}

/** "+3.6" / "−2.1" / "±0.0" (percentage points). */
function signedPoints(delta) {
  const pp = delta * 100;
  if (Math.abs(pp) < 0.05) return `±${fmt.dec(0)}`;
  return `${pp > 0 ? "+" : "−"}${fmt.dec(Math.abs(pp))}`;
}

/** Fill the editor's live result. */
function updateEditor(v) {
  if (state.editing === null) return;
  const diff = v.overall - v.version.overall;
  $("editor-score").textContent = fmt.pct(v.overall);
  $("editor-delta").textContent = t("editorDelta", signedPoints(diff), Math.abs(diff) < 0.0005);
  $("editor-scores").replaceChildren(
    ...v.results.map((r, k) => {
      const cmp = base.comparisons[k];
      const before = v.version.results[k];
      const text = r.available
        ? `${cmp.title} ${fmt.pct(r.score)} (${signedPoints(r.score - before.score)})`
        : `${cmp.title} –`;
      return el("li", null, text);
    })
  );
}

function update() {
  const v = computeView();
  updateNavigator(v);
  updateCouncil(v);
  updateCallToAction(v);
  updateComparisons(v);
  updateEditor(v);
  renderHistory();
}

// Start --------------------------------------------------------------------------

/** Show an error box instead of the content. */
function showError(key, err) {
  console.error(err);
  const box = $("load-error");
  box.textContent = t(key);
  box.hidden = false;
}

/**
 * How far visitors scroll: the event "section_view" is sent once per page
 * view for each part of the page that has come into view (at least part of
 * it on screen), from top to bottom: the Council's cards, the comparisons,
 * the history chart and the end of the page (footer). Sent only with
 * consent, like every event; the parts on screen when consent is given
 * are counted at that moment.
 */
function setupSectionTracking() {
  const sections = {
    council: $("council-panel"),
    comparisons: $("comparisons"),
    history: $("history"),
    end: document.querySelector(".footer"),
  };
  const names = new Map(Object.entries(sections).map(([name, node]) => [node, name]));
  const visible = new Set(); // names of the parts on screen right now
  const send = (name) => trackOnce("section_view", { section: name });
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const name = names.get(entry.target);
      if (entry.isIntersecting) {
        visible.add(name);
        send(name);
      } else {
        visible.delete(name);
      }
    }
  });
  for (const node of names.keys()) if (node) observer.observe(node);
  window.addEventListener("analytics-consent", () => visible.forEach(send));
}

/**
 * "#ersetzen" opens the editor for the member who is leaving: links in the
 * texts ("Jetzt Guy Parmelin ersetzen") and arriving with
 * bundesrat.fyi/#ersetzen (e.g. from a post). On arrival, the intro text is
 * loaded first, so the page doesn't move after scrolling to the editor.
 */
function setupReplaceLinks(content) {
  const LINK = "#ersetzen";
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.(`a[href="${LINK}"]`);
    if (!a) return;
    e.preventDefault();
    openReplacement("intro");
  });
  window.addEventListener("hashchange", () => {
    if (location.hash === LINK) openReplacement("link");
  });
  if (location.hash === LINK) content.then(() => openReplacement("link"));
}

async function main() {
  setupStaticText();
  setupAnalytics(); // consent banner; Google Analytics only after consent
  const content = loadContent(); // longer texts (Markdown), loaded alongside the data

  let data;
  try {
    data = await loadData();
  } catch (err) {
    return showError("loadError", err); // e.g. opened via file:// or no server
  }

  try {
    base = computeBase(data, todayIso());
    // Start with today's Council (or the latest one if today has a gap).
    state.index = base.currentIndex >= 0 ? base.currentIndex : base.versions.length - 1;
    setupNavigator();
    setupComparisons();
    setupHistory();
    setupReplacements();
    setupTooltip();
    setupFlagLabels();
    update();
    setupSectionTracking();
    setupReplaceLinks(content);
  } catch (err) {
    return showError("renderError", err); // e.g. old cached files mixed with new ones
  }
}

main();
