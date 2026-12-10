import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { basename, delimiter, join, isAbsolute } from "node:path";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { isWithin } from "./manifest.js";

function executable() {
  const configured = process.env.XPELL_INTEGRATION_CHROMIUM;
  const names = configured ? [configured] : ["chromium", "chromium-browser", "google-chrome"];
  for (const name of names) {
    const paths = isAbsolute(name) ? [name] : (process.env.PATH ?? "").split(delimiter).filter(Boolean)
      .map(directory => join(directory, name));
    for (const file of paths) {
      try {
        accessSync(file, constants.X_OK);
        return realpathSync(file);
      } catch {
        // Try the next PATH entry.
      }
    }
  }
  throw new Error("Chromium executable unavailable");
}

interface Probe {
  name: string;
  entries: string[];
  assets: { url: string; file: string }[];
}

async function smoke(probe: Probe) {
  const consumer = realpathSync(process.cwd());
  const installed = realpathSync(join(consumer, "node_modules", probe.name));
  if (!isWithin(join(consumer, "node_modules"), installed)) throw new Error("Browser package resolved outside consumer");
  const entries = new Set(probe.entries.map(entry => entry === "." ? probe.name : probe.name + entry.slice(1)));
  const seen = new Set<string>();
  const output = await build({
    stdin: {
      contents: [...entries].map((entry, index) =>
        `import * as entry${index} from ${JSON.stringify(entry)}; window.__xpellSmoke${index} = entry${index};`)
        .join("\n") + '\ndocument.body.dataset.xpellSmoke = "passed";',
      sourcefile: "xpell-smoke.mjs", resolveDir: consumer,
    },
    absWorkingDir: consumer, outfile: "entry.js", bundle: true, write: false, platform: "browser",
    format: "esm", logLevel: "silent", nodePaths: [],
    loader: { ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl", ".png": "dataurl",
      ".jpg": "dataurl", ".svg": "dataurl" },
    plugins: [{
      name: "installed-package-entrypoints",
      setup(bundler) {
        bundler.onResolve({ filter: /.*/ }, async args => {
          if (args.pluginData || args.importer !== join(consumer, "xpell-smoke.mjs") || !entries.has(args.path)) return;
          const result = await bundler.resolve(args.path, {
            kind: args.kind, resolveDir: consumer, pluginData: { resolved: true },
          });
          if (result.errors.length) return { errors: result.errors };
          if (result.external || !result.path || !isWithin(installed, realpathSync(result.path))) {
            return { errors: [{ text: "Browser entrypoint resolved outside its installed package" }] };
          }
          seen.add(args.path);
          return { path: result.path };
        });
      },
    }],
  });
  if (seen.size !== entries.size) throw new Error("Browser entrypoint resolution was incomplete");

  const files = new Map(output.outputFiles.map(file => ["/" + basename(file.path), file.contents]));
  if ([...entries].some(entry => entry.endsWith(".css")) && !files.has("/entry.css")) {
    throw new Error("Browser stylesheet was not bundled");
  }
  const assets = new Map(probe.assets.map(asset => [asset.url, asset.file]));
  const origin = "http://xpell-smoke.invalid";
  const errors: string[] = [];
  let browser: Browser | undefined;
  const stop = () => { void browser?.close(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    browser = await chromium.launch({
      executablePath: executable(), headless: true, timeout: 20_000,
      args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.routeWebSocket("**/*", socket => {
      errors.push("Unexpected browser WebSocket");
      return socket.close();
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.pathname === "/") {
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><html><head>' +
            (files.has("/entry.css") ? '<link rel="stylesheet" href="/entry.css">' : '') +
            '</head><body><script type="module" src="/entry.js"></script></body></html>',
        });
      }
      if (url.origin === origin && url.pathname === "/favicon.ico") return route.fulfill({ status: 204 });
      const content = url.origin === origin && files.get(url.pathname);
      if (content) {
        return route.fulfill({ body: Buffer.from(content), contentType: url.pathname.endsWith(".css") ?
          "text/css" : "text/javascript" });
      }
      const asset = assets.get(url.href);
      if (asset) return route.fulfill({ body: readFileSync(asset), headers: { "access-control-allow-origin": origin } });
      errors.push("Undeclared browser request");
      return route.abort();
    });
    await page.goto(origin + "/", { waitUntil: "networkidle", timeout: 20_000 });
    await page.locator('body[data-xpell-smoke="passed"]').waitFor({ state: "attached", timeout: 5_000 });
    if (files.has("/entry.css") && !await page.locator('link[href="/entry.css"]').evaluate(link =>
      Boolean((link as HTMLLinkElement).sheet))) throw new Error("Browser stylesheet did not load");
    if (errors.length) throw new Error("Browser entrypoint emitted an error");
    console.log(browser.version());
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    await browser?.close();
  }
}

await smoke(JSON.parse(process.argv[2])).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
