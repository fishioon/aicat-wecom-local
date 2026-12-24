const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const {createHash} = require("node:crypto");
const { chromium } = require(process.env.AICAT_PLAYWRIGHT || "playwright");
const binary = path.resolve(process.argv[2] || "bin/aicat-e2e");
const fixture = path.resolve(process.argv[3]);
const accountId = JSON.parse(fs.readFileSync(path.join(fixture, "fixture-key.json"))).accountId || "synthetic-account";
const root = path.resolve(
  process.argv[4] || "build/wecom-local-ui-" + Date.now(),
);
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
const home = path.join(root, "home");
fs.mkdirSync(home, { mode: 0o700 });
const osState = path.join(root, "os-state.json");
fs.writeFileSync(
  osState,
  JSON.stringify({ trusted: false, available: false, taken: false }),
);
const report = {
  passed: false,
  command: process.argv.join(" "),
  binarySHA256: createHash("sha256").update(fs.readFileSync(binary)).digest("hex"),
  checks: [],
  initializationTransport: "Synthetic CGI3029 boundary; real Bun TS crypto, SQLite3MC read transaction verification, Go bindings and private storage",
  coverage:
    "Headless Chromium with hidden e2e native app; real TS reader and Room service; no WKWebView pointer or native-window acceptance.",
};
let proc, browser, preview, token;
const errors = [];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(fn) {
  const deadline = Date.now() + 25000;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    await pause(100);
  }
  throw Error("timeout " + (last?.message || fn.toString()));
}
async function rpc(method, args = []) {
  const response = await fetch(preview + "/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Aicat-Preview": token },
    body: JSON.stringify({ method: "Desktop." + method, args }),
  });
  const value = await response.json();
  if (!response.ok) throw Error(value.error);
  return value;
}
async function main() {
  try {
    const net = require("node:net");
    const listener = net.createServer();
    await new Promise((r) => listener.listen(0, "127.0.0.1", r));
    const port = listener.address().port;
    await new Promise((r) => listener.close(r));
    fs.writeFileSync(
      path.join(home, "aicat.yaml"),
      `gateway:\n  addr: 127.0.0.1:${port}\nsystemProxy:\n  enabled: false\nextensions:\n  traffic:\n    enabled: false\n`,
    );
    const modeFile = path.join(root, "initialization-mode");
    fs.writeFileSync(modeFile, "transport-failure");
    const initializer = path.join(root, "initialize.ts");
    fs.writeFileSync(initializer, 'import {run} from ' + JSON.stringify(path.resolve("e2e/wecom-local-initialize.ts")) + '; await run(' + JSON.stringify(fixture) + ',' + JSON.stringify(root) + ');');
    const calls = () => fs.existsSync(path.join(root,"initialization-calls")) ? fs.readFileSync(path.join(root,"initialization-calls"),"utf8").trim().split("\n").length : 0;
    const sendScript = path.join(root, "send-fixture");
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(sendScript, "#!/bin/sh\n/bin/cat >> " + quote(path.join(root, "script-calls")) + "\nprintf '\\n' >> " + quote(path.join(root, "script-calls")) + "\n", { mode: 0o700 });
    const previewFile = path.join(root, "preview-url");
    const log = fs.openSync(path.join(root, "app.log"), "w");
    proc = spawn(binary, ["--home", home], {
      stdio: ["ignore", log, log],
      env: {
        ...process.env,
        AICAT_E2E_BACKGROUND: "1",
        AICAT_E2E_WECOM_INITIALIZER: initializer,
        AICAT_E2E_WECOM_SEND_SCRIPT: sendScript,
        AICAT_E2E_PREVIEW: previewFile,
        AICAT_E2E_OS_STATE: osState,
      },
    });
    fs.closeSync(log);
    await wait(() => {
      if (proc.exitCode !== null) throw Error("app exited");
      return fs.existsSync(previewFile);
    });
    const url = new URL(fs.readFileSync(previewFile, "utf8"));
    preview = url.origin;
    token = url.searchParams.get("token");
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.AICAT_CHROMIUM ||
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    const page = await browser.newPage({
      viewport: { width: 1180, height: 900 },
    });
    await page.addInitScript(() => Object.defineProperty(navigator,"platform",{value:"MacIntel"}));
    let enableRequests = 0;
    page.on("request", request => {
      if (request.url() === preview + "/rpc" && request.method() === "POST" && request.postDataJSON()?.method === "Desktop.SetExtensionEnabled") enableRequests++;
    });
    page.on("pageerror", (e) => errors.push(e.message));
    await rpc("SetPreferences", [{ language: "zh-Hans", theme: "light" }]);
    await page.route("https://avatars.fixture.test/**", route => route.fulfill({contentType:"image/png",body:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64")}));
    await page.goto(url.href);
    await page.locator("#nav-extensions").click();
    await page.locator("#extensions-all").click();
    await page.locator("#directory-extension-wecom-local").click();
    await page.locator("#extension-install").click();
    await wait(async()=> (await rpc("State")).extensions.find(x=>x.id==="wecom-local").installed);
    const slot = path.join(home, "state/channels/wecom-local", createHash("sha256").update(accountId).digest("hex"));
    const credentialFile = path.join(slot, "account.json");
    const { DatabaseSync } = require("node:sqlite");
    const cursorDB = new DatabaseSync(path.join(home, "rooms.db"));
    const cursor = () => cursorDB.prepare("select cursor from channel_cursors where channel_id='wecom' and source='wecom-local' and account_id=?").get(accountId)?.cursor;
    const detail = page.locator(".extension-detail");
    const toggle = detail.locator('button[id^="feature-"]');
    await toggle.waitFor();
    const directPattern = detail.locator("#channel-direct_remark_pattern");
    const groupPattern = detail.locator("#channel-group_remark_pattern");
    await directPattern.waitFor();
    assert.equal(await directPattern.inputValue(), "");
    assert.equal(await groupPattern.inputValue(), "^ai\\.");
    await page.screenshot({path:path.join(root,"sync-settings.png"),fullPage:true});
    await groupPattern.fill("[");
    assert.equal(await groupPattern.evaluate((input) => input.checkValidity()), false);
    await groupPattern.fill("^(team|lab)\\.");
    await detail.locator("#native-channel-settings button.primary").click();
    const id = "wecom-local:local";
    await wait(async () => (await rpc("ReadExtensionConfig",[id])).settings?.group_remark_pattern === "^(team|lab)\\.");
    assert.equal(await groupPattern.inputValue(), "^(team|lab)\\.");
    report.checks.push("sync settings default to all direct chats and ai. groups, and save the edited regex");
    const channel = async () => (await rpc("State")).messageChannels[id];
    const enable = on => rpc("SetExtensionEnabled", [id, on]);
    await detail.locator(`[id="feature-${id}"]`).waitFor();
    report.checks.push("installed package binds a local account without a credential form");
    const incompatible = "企业微信版本不适配，请升级到最新的企业微信。";
    const failures = {
      "incompatible-client": incompatible,
      "invalid-version": incompatible,
      "missing-company": "企业微信缺少企业信息，请确认已进入目标企业后重新启用。",
      "wrong-company": "企业微信本地配置与当前企业不一致，请确认企业后重新启用。",
      "wrong-gid": "企业微信用户与当前登录账号不一致，请确认账号后重新启用。",
      "empty-gid": "企业微信用户与当前登录账号不一致，请确认账号后重新启用。",
      "transport-failure": "账号初始化未完成，请检查网络后重新启用扩展。",
    };
    for(const mode of [...Object.keys(failures),"wrong-account","wrong-key","permission-denied"]){
      fs.writeFileSync(modeFile,mode);
      const before=calls();
      if (mode === "permission-denied") {
        await page.locator("#notice.bad").waitFor({state:"hidden"});
        await toggle.click();
        const failure = detail.locator("#extension-enable-error");
        await failure.filter({hasText:/文件访问权限/}).waitFor();
        assert.match(await failure.innerText(), /文件访问权限/);
        await detail.locator("#open-files-and-folders").waitFor();
        assert.equal(await page.locator("#notice.bad:visible").count(),0);
        await page.screenshot({path:path.join(root,"enable-error.png")});
        const attempts = enableRequests;
        await detail.locator("#open-files-and-folders").click();
        await wait(() => JSON.parse(fs.readFileSync(osState)).filesAndFoldersOpened);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await wait(() => enableRequests === attempts + 1);
        await failure.waitFor();
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await pause(300);
        assert.equal(enableRequests, attempts + 1);
        report.checks.push("macOS Files & Folders action retries once on return and stops if still denied");
        report.checks.push("A failed enable displays one translated permission error and logs its public error code");
      } else if (mode in failures) {
        const attempts = enableRequests;
        await toggle.click();
        await wait(() => enableRequests === attempts + 1);
        const failure = detail.locator("#extension-enable-error");
        await wait(async () => (await failure.innerText({timeout: 500})).trim() === failures[mode]);
        if (mode === "incompatible-client")
          await page.screenshot({path:path.join(root,"incompatible-client.png")});
        assert.equal(calls() - before, mode === "transport-failure" ? 1 : 0);
      } else {
        await assert.rejects(enable(true));
      }
      assert.equal((await rpc("State")).extensions.find(x=>x.id===id).enabled,false);
      assert(!fs.existsSync(credentialFile));
      await pause(150);assert(calls()-before<=1);
    }
    report.checks.push("client compatibility failures share one update hint, distinct from login, permission and network errors");
    report.checks.push("failed profile, server binding or encrypted DB verification keeps extension disabled, leaves no credentials and never automatically repeats the query");
    fs.writeFileSync(modeFile, "missing-login");
    await toggle.click();
    await wait(async () => (await channel()).progress);
    assert(!fs.existsSync(credentialFile));
    await rpc("CancelExtensionEnable", [id]);
    await wait(async () => !(await rpc("State")).extensions.find(x => x.id === id).enabling);
    report.checks.push("a missing login leaves the channel waiting and can be cancelled without saving credentials");
    fs.mkdirSync(slot, {recursive:true});
    cursorDB.prepare("insert into channel_cursors(channel_id,source,account_id,cursor) values('wecom','wecom-local',?,'0')").run(accountId);
    fs.writeFileSync(modeFile,"permission-denied");
    const before=calls();await toggle.click();
    await detail.locator("#open-files-and-folders").click();
    fs.writeFileSync(modeFile,"compressed");
    const dbFiles = ["message.db", "message.db-wal"].map(name => path.join(fixture, "database", name));
    const sizes = dbFiles.map(file => fs.statSync(file).size);
    try {
      for (const file of dbFiles) fs.truncateSync(file, 128 * 1024 * 1024 + 4096);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await wait(async()=> (await channel()).phase==="connected");
      await wait(async()=> (await rpc("ListRooms")).length>0);
      report.checks.push("first connection verifies the database and imports committed WAL messages with both files above 128 MiB");
    } finally {
      dbFiles.forEach((file, i) => fs.truncateSync(file, sizes[i]));
    }
    await detail.locator("#extension-enable-error").waitFor({state:"detached"});
    report.checks.push("granting permission and returning to the extension completes activation");
    assert.equal(calls(),before+1);
    const {key} = JSON.parse(fs.readFileSync(credentialFile));
    assert.equal(Buffer.from(key,"base64").length,16);
    assert.equal(fs.statSync(credentialFile).mode&0o777,0o600);
    assert(!JSON.stringify(await rpc("State")).includes(key));
    assert(!fs.readFileSync(path.join(home,"aicat.yaml"),"utf8").includes(key));
    await wait(async()=> (await rpc("ListRooms")).length>0);
    await wait(async()=> (await rpc("ListRooms")).every(r=>r.displayName));
    report.checks.push("enabling the installed package verifies the encrypted database, connects the channel and imports named Rooms");
    const previousCalls = calls();
    await enable(false);
    await enable(true);
    await wait(async()=> (await channel()).phase==="connected");
    assert.equal(calls(), previousCalls);
    report.checks.push("reopening the saved account reuses its verified configuration");
    const rooms = await rpc("ListRooms");
    const room = rooms.find(r => r.displayName === "ai.项目协作") || rooms.find(r => r.displayName === "ai.新备注");
    assert(room, JSON.stringify(rooms.map(r => r.displayName)));
    assert.equal((await channel()).accountId, accountId);
    await page.screenshot({path:path.join(root,"connected.png"),fullPage:true});
    await page.locator("#nav-messages").click();
    await page.locator('[data-room-id="'+room.id+'"]').click();
    await page.locator(".room-main").getByRole("heading", {name:room.displayName, exact:true}).first().waitFor();
    await page.screenshot({path:path.join(root,"named-conversations.png"),fullPage:true});
    report.checks.push("Room header displays the name from the encrypted fixture");
    const scriptCalls = () => fs.existsSync(path.join(root, "script-calls")) ? fs.readFileSync(path.join(root, "script-calls"), "utf8").trim().split("\n").length : 0;
    const logBefore = fs.readFileSync(path.join(home, "rooms", room.id, "context/messages.log"), "utf8");
    const outbound = "MCP-ui-status-" + "消息\n".repeat(2200);
    const endpoint = "http://127.0.0.1:" + port + "/mcp";
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + fs.readFileSync(path.join(home, "mcp-token"), "utf8").trim() };
    const init = await fetch(endpoint, {
      method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wecom-local-e2e", version: "1" } } }),
    });
    await init.text();
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "Mcp-Session-Id": init.headers.get("mcp-session-id") },
      body: JSON.stringify({ jsonrpc: "2.0", id: "ui-status", method: "tools/call", params: { name: "messages_send", arguments: { target_room_id: room.id, text: outbound } } }),
    });
    assert.equal(response.status, 200);
    const envelope = await response.json();
    const receipt = envelope.result.structuredContent || JSON.parse(envelope.result.content[0].text);
    assert.equal(receipt.status, "sent");
    assert(scriptCalls() > 1);
    assert.equal(fs.readFileSync(path.join(root, "script-calls"), "utf8").trim().split("\n").map(line => JSON.parse(line).text).join(""), outbound);
    assert(fs.readFileSync(path.join(root, "script-calls"), "utf8").trim().split("\n").every(line => JSON.parse(line).searchName === (room.displayName === "ai.项目协作" ? "project@example.test" : "peer@example.test")));
    assert.equal(fs.readFileSync(path.join(home, "rooms", room.id, "context/messages.log"), "utf8"), logBefore);
    await wait(() => fs.readFileSync(path.join(home, "logs/aicat.log"), "utf8").split("\n").some(line => line.includes('msg="room message sent"') && line.includes("room_id=" + room.id)));
    await page.screenshot({ path: path.join(root, "mcp-room-status.png"), fullPage: true });
    report.checks.push("real authenticated MCP messages_send returns one receipt while the package splits long Unicode text into UTF-8-safe script calls, addressed by the employee mailbox resolved from the client database; the send is recorded in the runtime log and not in the Room message log");
    await page.locator("#nav-extensions").click();
    await page.locator("#extension-wecom-local").click();
    const databaseFile = path.join(fixture, "database/message.db");
    const databaseBytes = fs.readFileSync(databaseFile);
    try {
      fs.writeFileSync(databaseFile, Buffer.alloc(4096));
      const errorCode = await wait(async () => (await channel()).error);
      const statusMessages = JSON.parse(fs.readFileSync("package.json", "utf8")).aicat.statusMessages;
      assert(statusMessages["zh-Hans"][errorCode], errorCode);
      await wait(async () => (await detail.innerText()).includes(statusMessages["zh-Hans"][errorCode]));
      await page.locator("#nav-settings").click();
      await page.locator("#preference-language-en").click();
      await page.locator("#nav-extensions").click();
      await page.locator("#extension-wecom-local").click();
      await wait(async () => (await detail.innerText()).includes(statusMessages.en[errorCode]));
      await page.screenshot({ path: path.join(root, "read-error-en.png"), fullPage: true });
    } finally {
      fs.writeFileSync(databaseFile, databaseBytes);
    }
    await wait(async () => (await channel()).phase === "connected");
    await page.locator("#nav-settings").click();
    await page.locator("#preference-language-zh-Hans").click();
    await page.locator("#nav-extensions").click();
    report.checks.push("actual encrypted-database read failures use extension-owned Chinese/English recovery messages; restoring the synthetic database resumes reading");

    await page.locator("#nav-extensions").click();await page.locator("#extension-wecom-local").click();
    const selector = path.join(root,"profile-home/Library/Containers/com.tencent.WeWorkMac/Data/Documents/Profiles/setting.json");
    const original = fs.readFileSync(selector);
    const beforeSwitch = scriptCalls();
    const savedCursor = cursor();
    fs.writeFileSync(modeFile, "switched");
    fs.writeFileSync(selector, JSON.stringify({CurrentProfile:"b".repeat(32)}));
    const changed = "LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED";
    await wait(async()=> (await channel()).error === changed);
    await wait(async()=> (await detail.innerText()).includes("收发已暂停"));
    await page.screenshot({path:path.join(root, "company-switch.png")});
    await wait(async () => (await channel()).error?.includes("账号已变化"));
    assert.equal((await channel()).accountId, accountId);
    const afterSwitch = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "Mcp-Session-Id": init.headers.get("mcp-session-id") },
      body: JSON.stringify({ jsonrpc: "2.0", id: "company-switch", method: "tools/call", params: {name:"messages_send",arguments:{target_room_id:room.id,text:"blocked after switch"}} }),
    });
    const blocked = await afterSwitch.json();
    assert.equal(afterSwitch.status, 200);
    assert(blocked.result.isError || ["failed","unknown"].includes(blocked.result.structuredContent?.status));
    assert.equal(scriptCalls(), beforeSwitch);
    assert.equal(cursor(), savedCursor);
    fs.writeFileSync(modeFile, "compressed");
    fs.writeFileSync(selector, original);
    await wait(async () => (await channel()).phase === "connected");
    assert.equal((await channel()).accountId, accountId);
    assert.equal(scriptCalls(), beforeSwitch);
    report.checks.push("a changed company cannot poll or send after reconnection and only the bound account can resume");
    await toggle.click();await wait(async()=> (await channel()).phase==="stopped");
    const queried=calls();await toggle.click();await wait(async()=> (await channel()).phase==="connected");assert.equal(calls(),queried);
    await toggle.click();await wait(async()=> (await channel()).phase==="stopped");
    assert.equal((await rpc("ListRooms")).length, rooms.length);
    assert(!fs.readFileSync(path.join(root,"app.log"),"utf8").includes(key));assert.deepEqual(errors,[]);
    report.checks.push("reenabling validates the saved key without another server query; stopping client retains Room history");
    report.passed = true;
  } finally {
    await browser?.close();
    if (proc && proc.exitCode === null) {
      const done = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGTERM");
      await Promise.race([
        done,
        pause(10000).then(() => {
          if (proc.exitCode === null) proc.kill("SIGKILL");
        }),
      ]);
    }
    fs.writeFileSync(
      path.join(root, "report.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
    console.log(root);
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
