const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../js/app.js"), "utf8").replaceAll("\r\n", "\n");

test("CSV exports encode formula-like strings as literal cells and preserve ordinary data", async () => {
  let exportBlob;
  const tableStart = source.indexOf("class CyberTable {");
  const tableEnd = source.indexOf("\n}\n", tableStart);
  const CyberTable = runInNewContext(source.slice(tableStart, tableEnd + 2) + "\nCyberTable", {
    Blob,
    URL: { createObjectURL(blob) { exportBlob = blob; return "blob:fixture"; } },
    document: { createElement: () => ({ click() {} }) },
    showToast() {},
  });
  const table = new CyberTable({ columns: [{ key: "value", label: "Label, text" }] });
  const values = ["=text", "+text", "-text", "@text", "\ttext", "\rtext", "\ntext", "\0text", " \u200b＝text", 'A,"B"\nC', -30, null];
  table.allData = values.map(value => ({ value }));
  table.exportCSV();

  const protectedCells = values.slice(0, 9).map(value => `"'${value}"`);
  assert.equal(await exportBlob.text(), ['"Label, text"', ...protectedCells, '"A,""B""\nC"', '"-30"', '""'].join("\n"));
  assert.deepEqual(table.allData.map(row => row.value), values);
});

const chromium = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome",
].find(existsSync);
const browserSkip = process.env.CTMS_TEST_BROWSER !== "1" ? "Set CTMS_TEST_BROWSER=1 to run Chromium" : !chromium && "Chromium is not installed";

test("PDF export uses the shipped local module and writes only filtered rows in Chromium", { skip: browserSkip }, t => {
  const directory = mkdtempSync(join(tmpdir(), "ctms-exports-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  // Mirror the served asset layout so app.js resolves its production import.
  mkdirSync(join(directory, "js"));
  mkdirSync(join(directory, "vendor"));
  writeFileSync(join(directory, "js", "app.js"), source);
  copyFileSync(join(__dirname, "../vendor/soc-pdf.js"), join(directory, "vendor", "soc-pdf.js"));
  const fixture = join(directory, "index.html");
  writeFileSync(fixture, `<!doctype html>
      <body class="soc-app"><output id="result">PENDING</output><p id="toast"></p>
      <script>
        Object.defineProperty(window, "localStorage", { value: { getItem: key =>
          key === "cy_user" ? JSON.stringify({ token: "fixture", role: "Analyst" }) : null } });
      </script>
      <script src="js/app.js"></script>
      <script type="module">
        import "./vendor/soc-pdf.js";
        const report = value => { document.querySelector("#result").textContent = value; };
        (async () => {
          let exportBlob;
          const { promise: download, resolve: downloadRequested } = Promise.withResolvers();
          const createObjectURL = URL.createObjectURL;
          URL.createObjectURL = blob => { exportBlob = blob; return createObjectURL.call(URL, blob); };
          const dispatch = HTMLAnchorElement.prototype.dispatchEvent;
          HTMLAnchorElement.prototype.dispatchEvent = function (event) {
            if (event.type === "click" && this.download.endsWith(".pdf")) {
              downloadRequested();
              return false;
            }
            return dispatch.call(this, event);
          };
          const table = new CyberTable({ searchId: "search", columns: [{ key: "value", label: "Event" }] });
          const search = document.createElement("input");
          search.id = "search";
          search.value = "Included";
          document.body.append(search);
          table.allData = [{ value: "Included record" }, { value: "Omitted record" }];
          window._table = table;
          report("Export started");
          await exportPDF("Release fixture");
          report("PDF generated");
          const pdf = await exportBlob?.text();
          const valid = pdf?.startsWith("%PDF-") && pdf.includes("Included record") && !pdf.includes("Omitted record");
          if (!valid) return "Unexpected PDF result: " + document.querySelector("#toast").textContent;
          report("PDF contents verified");
          await download;
          return "PASS";
        })().then(report, error => report(error.message));
      </script>`);
  const html = execFileSync(chromium, [
    "--headless", "--disable-gpu", "--disable-background-networking", "--disable-component-update",
    "--disable-extensions", "--disable-sync", "--no-first-run", "--no-default-browser-check",
    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND", "--allow-file-access-from-files",
    "--virtual-time-budget=6000", "--dump-dom", "--user-data-dir=" + join(directory, "browser-profile"),
    pathToFileURL(fixture).href,
  ], { encoding: "utf8", timeout: 45000, windowsHide: true });
  assert.equal(html.match(/<output id="result">([^<]*)<\/output>/)?.[1], "PASS");
});
