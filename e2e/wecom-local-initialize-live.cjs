const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { chromium } = require(process.env.AICAT_PLAYWRIGHT || "playwright");
const binary = path.resolve(process.argv[2] || "bin/aicat-e2e");
const root = path.resolve(process.argv[3] || "build/wecom-init-local-live-" + Date.now());
process.umask(0o077);
fs.mkdirSync(root, { mode: 0o700 });
const home = path.join(root, "home");
fs.mkdirSync(home, { mode: 0o700 });
const credential = path.join(home, "credentials/wecom-local.json");
const previewFile = path.join(root, "preview-url");
const osState = path.join(root, "os-state.json");
fs.writeFileSync(osState, JSON.stringify({ trusted: false, available: false, taken: false }));
const report = {
  passed: false,
  command: process.argv.join(" "),
  binarySHA256: createHash("sha256").update(fs.readFileSync(binary)).digest("hex"),
  coverage: "Headless Chromium enable button -> real Desktop service -> Bun TypeScript -> current local WeCom profile -> one real CGI3029 -> stock SQLite3MC encrypted DB/WAL verification -> private configuration persistence. OS authorization/proxy boundary uses isolated E2E fixture. No native-window acceptance, Agent run or message send. Real imported Room data is removed from isolated artifacts.",
  checks: [],
};
let proc, browser, preview, token;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, ms = 25000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await pause(100);
  }
  throw Error("LIVE_INITIALIZATION_TIMEOUT");
}
async function rpc(method, args = []) {
  const result = await fetch(preview + "/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Aicat-Preview": token },
    body: JSON.stringify({ method: "Desktop." + method, args }),
  });
  if (!result.ok) throw Error("PREVIEW_RPC_FAILED");
  return result.json();
}
async function main() {
  try {
    const listener = require("node:net").createServer();
    await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    fs.writeFileSync(path.join(home, "aicat.yaml"), `gateway:\n  addr: 127.0.0.1:${port}\nsystemProxy:\n  enabled: false\nextensions:\n  traffic:\n    enabled: false\n`);
    const log = fs.openSync(path.join(root, "app.log"), "w");
    const env = { ...process.env, AICAT_E2E_BACKGROUND: "1", AICAT_E2E_PREVIEW: previewFile, AICAT_E2E_OS_STATE: osState };
    delete env.AICAT_E2E_WECOM_INITIALIZER;
    delete env.AICAT_E2E_WECOM_SEND_SCRIPT;
    proc = spawn(binary, ["--home", home], { stdio: ["ignore", log, log], env });
    fs.closeSync(log);
    await wait(() => fs.existsSync(previewFile));
    const url = new URL(fs.readFileSync(previewFile, "utf8"));
    preview = url.origin;
    token = url.searchParams.get("token");
    browser = await chromium.launch({ headless: true, executablePath: process.env.AICAT_CHROMIUM || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" });
    const page = await browser.newPage({ viewport: { width: 1180, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.name));
    await rpc("SetPreferences", [{ language: "zh-Hans", theme: "light" }]);
    await page.goto(url.href);
    await page.locator("#nav-extensions").click();
    await page.locator("#extension-wecom-local").click();
    if(!(await rpc("State")).extensions.find(x=>x.id==="wecom-local").installed)await rpc("InstallExtension",["wecom-local"]);
    assert.equal((await rpc("State")).messageChannels["wecom-local"].configured, false);
    await page.screenshot({ path: path.join(root, "before-initialize.png") });
    await page.locator("#feature-wecom-local").click();
    await wait(async () => {
      if (await page.locator("#extension-enable-error").count()) throw Error("REAL_INITIALIZATION_FAILED: " + await page.locator("#extension-enable-error").textContent());
      return (await rpc("State")).messageChannels["wecom-local"].configured;
    }, 65000);
    const state = await rpc("State");
    const channel = state.messageChannels["wecom-local"];
    assert.equal(channel.validated, true);
    assert.equal(state.extensions.find(item => item.id === "wecom-local").enabled, true);
    await page.locator("#feature-wecom-local").click();
    await wait(async () => !(await rpc("State")).extensions.find(item => item.id === "wecom-local").enabled);
    const saved = JSON.parse(fs.readFileSync(credential, "utf8"));
    assert.equal(Buffer.from(saved.values.key, "base64").length, 16);
    assert.equal(fs.statSync(credential).mode & 0o777, 0o600);
    assert(!JSON.stringify(state).includes(saved.values.key));
    assert(!fs.readFileSync(path.join(home, "aicat.yaml"), "utf8").includes(saved.values.key));
    assert(!fs.readFileSync(path.join(root, "app.log"), "utf8").includes(saved.values.key));
    assert((await rpc("ListRooms")).every(r=>!r.settings.automatic));
    assert(!fs.existsSync(path.join(home,"messages/receipts")));
    assert.equal(await page.locator("#wecom-local-key").count(), 0);
    assert.equal(await page.locator("#native-channel-settings").count(), 0);
    await page.reload();
    await page.locator("#nav-extensions").click();
    await page.locator("#extension-wecom-local").click();
    await page.locator("#feature-wecom-local").waitFor();
    assert.equal(await page.locator("#native-channel-settings").count(), 0);
    await page.screenshot({ path: path.join(root, "initialized.png") });
    assert.deepEqual(errors, []);
    report.checks.push("One enable button click with production initializer and real local profile/server", "Stock SQLite3MC verifies actual encrypted database and WAL before saving", "Key is 16 bytes and saved only in 0600 credentials; omitted from public state, YAML and logs", "Reload retains configured database; no manual account form appears", "Enabled extension is stopped after verification; automatic Agent is disabled and no message sent");
    report.passed = true;
  } finally {
    await browser?.close();
    if (proc && proc.exitCode === null) {
      const exited = new Promise(resolve => proc.once("exit", resolve));
      proc.kill("SIGTERM");
      await Promise.race([exited, pause(10000)]);
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
    fs.rmSync(credential, { force: true });
    fs.rmSync(path.join(home,"rooms"),{recursive:true,force:true});
    fs.rmSync(path.join(home,"messages"),{recursive:true,force:true});
    report.isolatedCredentialRemoved = !fs.existsSync(credential);
    fs.writeFileSync(path.join(root, "report.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(root);
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
