const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { existsSync, mkdtempSync, readFileSync, rmSync } = require("node:fs");
const http = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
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

test("PDF export uses the shipped local module and writes only filtered rows in Chromium", { skip: browserSkip, timeout: 55000 }, async t => {
  const browserDirectory = mkdtempSync(join(tmpdir(), "ctms-exports-"));
  t.after(() => rmSync(browserDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const pdfModule = readFileSync(join(__dirname, "../vendor/soc-pdf.js"));
  const { promise: completed, resolve: report } = Promise.withResolvers();
  let pdfRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/js/app.js") res.writeHead(200, { "Content-Type": "text/javascript" }).end(source);
    else if (req.url === "/vendor/soc-pdf.js") {
      pdfRequests++;
      res.writeHead(200, { "Content-Type": "text/javascript" }).end(pdfModule);
    } else if (req.url === "/result" && req.method === "POST") {
      let result = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { result += chunk; });
      req.on("end", () => { res.writeHead(204).end(); report(result); });
    } else if (req.url === "/") res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
      <body class="soc-app"><p id="toast"></p>
      <script>localStorage.setItem("cy_user", JSON.stringify({ token: "fixture", role: "Analyst" }));</script>
      <script src="/js/app.js"></script>
      <script>
        const report = body => fetch("/result", { method: "POST", body });
        (async () => {
          let exportBlob;
          const { promise: download, resolve: downloadRequested } = Promise.withResolvers();
          URL.createObjectURL = blob => { exportBlob = blob; return "blob:" + location.origin + "/ctms-fixture"; };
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
          await exportPDF("Release fixture");
          const pdf = await exportBlob?.text();
          const valid = pdf?.startsWith("%PDF-") && pdf.includes("Included record") && !pdf.includes("Omitted record");
          if (!valid) return "Unexpected PDF result: " + document.querySelector("#toast").textContent;
          await download;
          return "PASS";
        })().then(report, error => report(error.message));
      </script>`);
    else res.writeHead(404).end();
  });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = spawn(chromium, [
    "--headless", "--disable-gpu", "--disable-background-networking", "--disable-component-update",
    "--disable-extensions", "--disable-sync", "--no-first-run", "--no-default-browser-check",
    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--user-data-dir=" + browserDirectory, `http://127.0.0.1:${server.address().port}/`,
  ], { windowsHide: true, stdio: "ignore" });
  const exited = once(browser, "exit");
  const deadline = setTimeout(() => report("Chromium did not report a PDF result within 45 seconds"), 45000);
  try {
    const result = await Promise.race([completed, exited.then(([code, signal]) => `Chromium exited before reporting (${code ?? signal})`)]);
    assert.equal(result, "PASS");
    assert.equal(pdfRequests, 1);
  } finally {
    clearTimeout(deadline);
    browser.kill();
    await exited.catch(() => {});
  }
});
