const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { Script } = require("node:vm");

const page = readFileSync(join(__dirname, "../dashboard.html"), "utf8");
const styles = readFileSync(join(__dirname, "../css/cyber.css"), "utf8");
const socStyles = readFileSync(join(__dirname, "../css/soc.css"), "utf8");
const shell = readFileSync(join(__dirname, "../js/soc-shell.js"), "utf8");

test("Dashboard inline JavaScript parses", () => {
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length > 0);
  for (const [, source] of scripts) new Script(source);
});

function setupDashboardFixture() {
  // This resembles markup but has no executable fixture code.
  const text = `Match <em data-fixture-marker="extra">& 'literal'</em><script type="text/plain">plain text</` + `script>`;
  const unexpectedBadge = `Unexpected" data-fixture-marker="extra ${text}`;
  const recent = [unexpectedBadge, "Open", "In Progress", "Resolved"].map((status, index) => ({
    incident_id: index + 1, threat_name: text, system_name: text, status, incident_date: "2026-01-10T12:00:00Z",
  }));
  const api = {
    dashboard: { recent, open_incidents: 1, critical_threats: 1, resolved: 1, total_vulns: 2, total_patches: 3 },
    threats: [
      { threat_name: text, threat_type: text, severity_level: unexpectedBadge },
      { threat_name: "Match high", threat_type: text, severity_level: "High" },
      { threat_name: "Match critical", threat_type: "standard", severity_level: "Critical" },
      { threat_name: "Match low", threat_type: "__proto__", severity_level: "Low" },
    ],
    incidents: recent,
    systems: Array.from({ length: 4 }, () => ({ system_name: text, os_type: text, ip_address: "127.0.0.1" })),
    analysts: Array.from({ length: 4 }, () => ({ name: text, specialization: text })),
  };
  const charts = new Map();
  let loaded;
  const ready = new Promise(resolve => { loaded = resolve; });
  const fixture = { text, unexpectedBadge, charts, ready, failSearch: false };
  window.dashboardFixture = fixture;
  Object.defineProperty(window, "localStorage", { value: { getItem: () => '{"username":"Fixture user","role":"Viewer","token":"fixture"}' } });
  window.logout = () => { fixture.signedOut = true; };
  window.toggleTheme = () => document.body.classList.toggle("light-mode");
  window.setInterval = () => 1;
  window.API = "http://localhost:3000/api/";
  window.authFetch = async url => {
    const endpoint = url.split("/").at(-1);
    if (fixture.failSearch || !Object.hasOwn(api, endpoint)) throw new Error("Fixture API failure");
    return { json: async () => api[endpoint] };
  };
  window.createSocChart = (canvas, configuration) => {
    charts.set(canvas.id, configuration);
    if (canvas.id === "lineChart") loaded();
    return { destroy() {} };
  };
}

async function checkDashboardFixture() {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const { text, unexpectedBadge, charts } = window.dashboardFixture;
  const recent = document.getElementById("tbody");
  const matrix = document.getElementById("atlas-matrix");
  const box = document.getElementById("globalResults");
  const body = document.getElementById("globalResultsBody");
  const searchInput = document.getElementById("globalSearch");
  const unexpectedMarkup = "em, script, [data-fixture-marker], [onclick], [onerror]";

  await window.dashboardFixture.ready;
  check(recent.rows.length === 4 && recent.rows[0].cells.length === 5, "Recent incident table layout changed");
  const cells = recent.rows[0].cells;
  check(cells[0].textContent === "#001" && cells[4].textContent === "2026-01-10", "Recent incident ID or date format changed");
  check(cells[1].textContent === text && cells[2].textContent === text, "Incident names did not render literally");
  check(cells[3].firstElementChild.className === "badge" && cells[3].textContent === unexpectedBadge, "Unexpected incident status changed the badge");
  check(["open", "inprogress", "resolved"].every((status, index) =>
    recent.rows[index + 1].cells[3].firstElementChild.className === `badge badge-${status}`), "Known incident badges changed");
  check(!recent.querySelector(unexpectedMarkup), "Recent incidents created unexpected markup or attributes");
  check(getComputedStyle(cells[0]).fontSize === "11px", "Recent incident styling changed");

  const rows = [...matrix.tBodies[0].rows];
  const labels = rows.map(row => row.cells[0].textContent);
  const matched = rows.find(row => row.cells[0].textContent === text);
  check(labels.length === 3 && labels.includes(text) && labels.includes("__proto__"), "Heatmap labels were altered");
  check(matched.cells[2].textContent === "1" && matched.cells[5].textContent === "1" &&
    matrix.tFoot.rows[0].lastElementChild.textContent === "4", "Heatmap lost a record or assigned the wrong severity");
  check(!matrix.querySelector("em, script, [data-fixture-marker], [onclick], [onerror]"), "Heatmap created unexpected markup or attributes");
  matched.cells[2].querySelector("button").click();
  check(document.getElementById("atlas-insight").textContent.includes("Match high"), "Heatmap selection did not reveal supporting records");
  const atlasView = document.getElementById("atlas-view");
  atlasView.value = "incidents";
  atlasView.dispatchEvent(new Event("change"));
  const selectedIncident = matrix.tBodies[0].rows[0].cells[5].querySelector("button");
  selectedIncident.click();
  check(document.querySelector("#atlas-insight a").getAttribute("href") === "incidents.html?incident=1", "Heatmap incident drill-down used the wrong record");
  atlasView.value = "threats";
  atlasView.dispatchEvent(new Event("change"));
  check(charts.get("lineChart").data.datasets[0].data.length === 7 && charts.size === 1, "Incident trend did not render seven days");
  const activity = incidentActivity([
    { incident_date: "2026-01-04T10:00:00Z" },
    { incident_date: "2026-01-10T03:00:00Z" },
    { incident_date: "2026-01-10T20:00:00Z" },
    { incident_date: "2026-01-03T20:00:00Z" },
    { incident_date: "invalid" },
  ], new Date("2026-01-10T12:00:00Z"));
  check(activity.labels.join(",") === "01-04,01-05,01-06,01-07,01-08,01-09,01-10" &&
    activity.counts.join(",") === "1,0,0,0,0,0,2", "Activity did not count incident dates in the UTC window");

  const nav = document.querySelector("#soc-sidebar");
  check(nav.querySelector('[aria-current="page"]')?.getAttribute("href") === "dashboard.html", "Current page missing from navigation");
  check(!nav.querySelector('a[href="users.html"], a[href="auditlogs.html"]'), "Viewer saw restricted navigation");
  const luminance = color => color.trim().slice(1).match(/../g).map(pair => parseInt(pair, 16) / 255)
    .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
    .reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
  function checkContrast() {
    const theme = getComputedStyle(document.body);
    const contrast = (a, b) => {
      const levels = [a, b].map(variable => luminance(theme.getPropertyValue(variable))).sort((x, y) => y - x);
      return (levels[0] + .05) / (levels[1] + .05);
    };
    for (const surface of ["--bg", "--panel", "--input-bg", "--th-bg", "--soc-sidebar"]) {
      check(contrast("--subtext", surface) >= 4.5, "Secondary text contrast below 4.5:1 on " + surface);
    }
    check(contrast("--control-border", "--input-bg") >= 3, "Input boundary contrast below 3:1");
  }
  checkContrast();
  const metrics = ["s1", "s2", "s3"].map(id => parseFloat(getComputedStyle(document.getElementById(id)).fontSize));
  check(metrics[0] > metrics[1] && metrics[1] > metrics[2] && metrics[2] >= 18, "Risk metric hierarchy was lost");
  const main = document.getElementById("soc-main");
  check(main.scrollWidth <= main.clientWidth + 1, "Atlas required horizontal page scrolling");
  const account = document.querySelector(".soc-account");
  account.querySelector("summary").click();
  document.getElementById("soc-theme").click();
  check(account.open && document.body.classList.contains("light-mode"), "Account theme toggle failed");
  checkContrast();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  check(!account.open && document.activeElement === account.querySelector("summary"), "Account menu failed to close and return focus");
  const navToggle = document.querySelector(".soc-nav-toggle");
  if (matchMedia("(max-width: 780px)").matches) {
    navToggle.click();
    check(navToggle.getAttribute("aria-expanded") === "true" && !nav.inert, "Mobile navigation did not open");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    check(navToggle.getAttribute("aria-expanded") === "false" && nav.inert &&
      document.activeElement === navToggle, "Mobile navigation did not close and return focus");
    check(document.getElementById("soc-nav-tooltip").hidden, "Mobile navigation unexpectedly showed rail tooltips");
  } else {
    const link = nav.querySelector('a[href="incidents.html"]');
    const tooltip = document.getElementById("soc-nav-tooltip");
    const assertTip = () => check(!tooltip.hidden && tooltip.getAttribute("role") === "tooltip" &&
      tooltip.textContent === "Incidents" && link.getAttribute("aria-describedby") === tooltip.id,
      "Collapsed rail did not provide an accessible tooltip");
    link.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    assertTip();
    link.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    tooltip.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await new Promise(resolve => setTimeout(resolve, 180));
    assertTip();
    tooltip.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    await new Promise(resolve => setTimeout(resolve, 180));
    check(tooltip.hidden && !link.hasAttribute("aria-describedby"), "Tooltip did not close after hover ended");
    link.focus();
    assertTip();
    link.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    check(tooltip.hidden && document.activeElement === link, "Escape did not dismiss the tooltip without moving focus");
    const collapse = nav.querySelector(".soc-collapse");
    collapse.click();
    link.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    check(tooltip.hidden && !document.body.classList.contains("soc-collapsed"), "Expanded navigation showed a redundant tooltip");
    link.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
  }
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
  const palette = document.querySelector(".soc-palette");
  const paletteQuery = palette.querySelector("input");
  check(palette.open && document.activeElement === paletteQuery, "Ctrl+K did not open and focus the command palette");
  check(!palette.querySelector('a[href="users.html"]'), "Viewer saw the Users command");
  paletteQuery.value = "inci";
  paletteQuery.dispatchEvent(new Event("input"));
  check(palette.querySelectorAll("a").length === 1 &&
    palette.querySelector("a").getAttribute("href") === "incidents.html", "Command filtering used the wrong destination");
  palette.close();
  document.dispatchEvent(new CustomEvent("ctms:incident-activity", {
    detail: { event: "new_incident", data: { id: 900, threat: text, status: "Open" } }
  }));
  const timeline = document.getElementById("activity-list");
  check(timeline.firstElementChild.textContent.includes(text) && !timeline.querySelector(unexpectedMarkup),
    "Live timeline did not render socket data as text");
  await load();
  check(recent.rows.length === 4 && matrix.tBodies[0].rows.length === 3, "Refresh duplicated Dashboard content");

  searchInput.value = "  MATCH  ";
  const pending = globalSearch(searchInput.value);
  check(box.style.display === "block" && body.textContent === "Searching...", "Search loading state changed");
  await pending;
  const groups = [...body.querySelectorAll(".search-group")].map(group => group.textContent);
  check(groups.join(",") === "THREATS (4),INCIDENTS (4),SYSTEMS (4),ANALYSTS (4)", "Search groups or counts changed");
  const links = [...body.querySelectorAll("a.search-result")];
  const destinations = ["threats.html", "incidents.html", "systems.html", "analyst.html"];
  check(links.length === 12 && links.every((link, index) =>
    link.getAttribute("href") === destinations[Math.floor(index / 3)]), "Result cap or fixed destination changed");
  for (const index of [0, 3, 6, 9]) {
    const card = links[index];
    check(card.textContent.includes(text), "Search content did not render literally");
    let clicked = false;
    card.addEventListener("click", event => {
      clicked = card.href === new URL(destinations[index / 3], document.baseURI).href;
      event.preventDefault();
    }, { once: true });
    card.click();
    check(clicked, "Search result click has the wrong destination");
  }
  check(links[0].querySelector(".badge").className === "badge" && links[3].querySelector(".badge").className === "badge",
    "Unexpected search badges must stay neutral");
  check(links[1].querySelector(".badge").className === "badge badge-high", "Known severity badge changed");
  check(!body.querySelector(unexpectedMarkup) && getComputedStyle(links[0]).display === "block", "Search results introduced unsafe markup or changed layout");

  const query = '<em data-fixture-marker="unmatched">nothing found</em>';
  await globalSearch(query);
  check(body.textContent === `No results found for "${query}"` && !body.querySelector(unexpectedMarkup), "No-result query was not rendered as literal text");
  window.dashboardFixture.failSearch = true;
  await globalSearch("match");
  check(body.textContent === "Search error — is the server running?", "Search error state changed");
  searchInput.value = "match";
  box.querySelector("button").click();
  check(box.style.display === "none" && searchInput.value === "", "Clear search did not reset the input and hide the panel");
}

const browser = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome",
].find(existsSync);
const browserSkip = process.env.CTMS_TEST_BROWSER !== "1" ? "Set CTMS_TEST_BROWSER=1 to run Chromium" : !browser && "Chromium is not installed";

test("Exposure Atlas safely renders incidents, heatmap drill-down, and search in Chromium", { skip: browserSkip }, () => {
  const fixturePage = page
    .replace('<link rel="stylesheet" href="css/cyber.css">', () => `<style>${styles}</style>`)
    .replace('<link rel="stylesheet" href="css/soc.css">', () => `<style>${socStyles}</style>`)
    .replace('<link rel="stylesheet" href="vendor/soc-vendor.css">', "")
    .replace('<script src="vendor/soc-vendor.js"></script>', "")
    .replace('<script src="js/app.js"></script>', `<script>(${setupDashboardFixture.toString()})();</script>`)
    .replace('<script src="js/soc-shell.js"></script>', () => `<script>${shell}</script>`)
    .replace("</body>", () => `<output id="test-result">NOT RUN</output><script>
      (${checkDashboardFixture.toString()})().then(
        () => { document.getElementById("test-result").textContent = "PASS"; },
        error => { document.getElementById("test-result").textContent = error.message; }
      );</script></body>`);
  assert.ok(!/<script\b[^>]*\bsrc=|<link\b[^>]*\bhref=/i.test(fixturePage), "Fixture must avoid external dependencies");
  const root = realpathSync(tmpdir());
  const directory = mkdtempSync(join(root, "ctms-dashboard-"));
  try {
    const fixture = join(directory, "index.html");
    writeFileSync(fixture, fixturePage);
    for (const width of [640, 1280]) {
      const html = execFileSync(browser, [
        "--headless", "--disable-gpu", "--disable-background-networking", "--disable-component-update",
        "--disable-extensions", "--disable-sync", "--no-first-run", "--no-default-browser-check",
        `--window-size=${width},900`,
        "--host-resolver-rules=MAP * ~NOTFOUND", "--virtual-time-budget=3000",
        `--user-data-dir=${join(directory, "browser-profile-" + width)}`, "--dump-dom", pathToFileURL(fixture).href,
      ], { encoding: "utf8", timeout: 25000, windowsHide: true });
      assert.equal(/<output id="test-result">([^<]*)<\/output>/.exec(html)?.[1], "PASS", "Atlas at " + width + "px");
    }
  } finally {
    assert.equal(dirname(realpathSync(directory)), root);
    rmSync(directory, { recursive: true, maxRetries: 5, retryDelay: 100 });
  }
});
