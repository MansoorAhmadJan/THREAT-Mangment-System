const { build } = require("esbuild");

function endpoint(name, originOnly = false) {
  const value = process.env[name]?.trim();
  if (!value) return "";

  let url;
  try { url = new URL(value); } catch { /* Reject invalid endpoints below. */ }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.href !== `${url.origin}${url.pathname}` ||
      (originOnly && url.pathname !== "/")) {
    throw new Error(`${name} must be an absolute HTTP(S) ${originOnly ? "origin" : "base URL"} without credentials, a query, or a fragment.`);
  }
  return originOnly ? url.origin : `${url.origin}${url.pathname.replace(/\/+$/, "")}/`;
}

async function main() {
  const bundle = { bundle: true, minify: true, outdir: "frontend/vendor" };
  const apiBase = endpoint("CTMS_API_BASE_URL");
  const socketOrigin = endpoint("CTMS_SOCKET_URL", true);
  await Promise.all([
    build({
      ...bundle,
      entryPoints: ["frontend/js/soc-vendor.js"],
      loader: { ".woff2": "file", ".woff": "file" },
      define: { CTMS_API_BASE_URL: JSON.stringify(apiBase), CTMS_SOCKET_URL: JSON.stringify(socketOrigin) }
    }),
    build({ ...bundle, entryPoints: ["frontend/js/soc-pdf.js"], format: "esm" })
  ]);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
