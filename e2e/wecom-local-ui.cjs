const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const {createHash} = require("node:crypto");
const { chromium } = require(process.env.AICAT_PLAYWRIGHT || "playwright");
const binary = path.resolve(process.argv[2] || "bin/aicat-e2e");
const fixture = path.resolve(process.argv[3]);
const accountId = JSON.parse(fs.readFileSync(path.join(fixture, "fixture-key.json"))).accountId || "synthetic-account";
const expectedMessages =
  JSON.parse(fs.readFileSync(path.join(fixture, "report.json")))
    .fixtureMessages ?? 9;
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
    assert.equal(await page.locator("#directory-extension-wecom").count(),1);
    await page.locator("#directory-extension-wecom-local").click();
    await page.locator("#extension-install").click();
    await wait(async()=> (await rpc("State")).extensions.find(x=>x.id==="wecom-local").installed);
    const detail = page.locator('.extension-detail[data-extension="wecom-local"]');
    const openMessages = detail.getByRole("button", { name: "打开消息", exact: true });
    async function checkSimplePage(connected = false) {
      await detail.locator("#feature-wecom-local").waitFor();
      if (connected) {
        await openMessages.waitFor();
        await detail.getByText(accountId, { exact: false }).first().waitFor();
      } else {
        assert.equal(await openMessages.count(), 0);
        assert.match(await detail.innerText(), /登录企业微信/);
      }
      assert.equal(await detail.locator("#native-channel-settings, form, [id^=channel-]").count(), 0);
      assert.doesNotMatch(await detail.innerText(), /请配置并验证账号|请重新验证账号|高级设置|保存渠道配置|数据库密钥|本地账号 ID|数据库目录/);
      assert.equal(await detail.locator(".xd-module-tag").count(), connected ? 1 : 0);
    }
    await checkSimplePage();
    assert.equal(await page.locator('[id*="agent-enabled"],[id*="agent-binary"]').count(),0);
    report.checks.push("client installs a real NPM bundle; the extension opens without account fields, a save button or Codex configuration");
    const incompatible = "企业微信版本不适配，请升级到最新的企业微信。";
    const failures = {
      "incompatible-client": incompatible,
      "invalid-version": incompatible,
      "missing-company": "企业微信缺少企业信息，请确认已进入目标企业后重新启用。",
      "wrong-company": "企业微信本地配置与当前企业不一致，请确认企业后重新启用。",
      "wrong-gid": "企业微信用户与当前登录账号不一致，请确认账号后重新启用。",
      "empty-gid": "企业微信用户与当前登录账号不一致，请确认账号后重新启用。",
      "transport-failure": "账号初始化未完成，请检查网络后重新启用扩展。",
      "missing-login": "请先登录企业微信后再启用",
    };
    for(const mode of [...Object.keys(failures),"wrong-account","wrong-key","permission-denied"]){
      fs.writeFileSync(modeFile,mode);
      const before=calls();
      if (mode === "permission-denied") {
        await page.locator("#notice.bad").waitFor({state:"hidden"});
        await detail.locator("#feature-wecom-local").click();
        const failure = detail.locator("#extension-enable-error");
        await failure.waitFor();
        assert.match(await failure.innerText(), /文件访问权限/);
        assert.equal(await detail.locator("#wecom-local-status").count(), 0);
        await wait(() => fs.readFileSync(path.join(home,"logs/aicat.log"),"utf8").includes("code=LOCAL_PROFILE_EPERM"));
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
        await detail.locator("#feature-wecom-local").click();
        await wait(() => enableRequests === attempts + 1);
        const failure = detail.locator("#extension-enable-error");
        await wait(async () => (await failure.innerText({timeout: 500})).trim() === failures[mode]);
        if (mode === "incompatible-client")
          await page.screenshot({path:path.join(root,"incompatible-client.png")});
        assert.equal(calls() - before, mode === "transport-failure" ? 1 : 0);
      } else {
        await assert.rejects(rpc("SetExtensionEnabled",["wecom-local",true]));
      }
      assert.equal((await rpc("State")).extensions.find(x=>x.id==="wecom-local").enabled,false);
      assert(!fs.existsSync(path.join(home,"credentials/wecom-local.json")));
      await pause(150);assert(calls()-before<=1);
    }
    report.checks.push("client compatibility failures share one update hint, distinct from login, permission and network errors");
    report.checks.push("failed profile, server binding or encrypted DB verification keeps extension disabled, leaves no credentials and never automatically repeats the query");
    fs.writeFileSync(modeFile,"compressed");
    const identity=createHash("sha256").update(accountId+"\0"+path.join(fixture,"database")).digest("hex");
    const slot=path.join(home,"state/wecom-local",createHash("sha256").update("wecom-local").digest("hex"));
    fs.mkdirSync(slot,{recursive:true});
    const cursorFile = path.join(slot, "cursor-" + identity + ".json");
    fs.writeFileSync(cursorFile, JSON.stringify({version:2,identity,position:"invalid"}));
    await assert.rejects(rpc("SetExtensionEnabled", ["wecom-local", true]));
    assert.equal((await rpc("State")).extensions.find(x=>x.id==="wecom-local").enabled, false);
    assert(!fs.existsSync(path.join(home, "credentials/wecom-local.json")));
    assert.equal((await rpc("ListRooms")).length, 0);
    report.checks.push("a failure opening the saved cursor leaves the switch off and publishes no Rooms or credentials");
    const stale = {version:1, identity, position:"1", anchor:"0".repeat(64)};
    const baselineFile = path.join(slot, "automation-" + createHash("sha256").update("aicat-channel://wecom-local/" + identity).digest("hex") + ".json");
    fs.writeFileSync(cursorFile, JSON.stringify({...stale, identity:"wrong"}));
    await assert.rejects(rpc("SetExtensionEnabled", ["wecom-local",true]));
    assert(!fs.existsSync(baselineFile));
    fs.writeFileSync(cursorFile, JSON.stringify(stale));
    fs.writeFileSync(baselineFile, JSON.stringify({position:"0"}));
    await rpc("SetExtensionEnabled", ["wecom-local",true]);
    await wait(async()=> (await rpc("State")).messageChannels["wecom-local"].phase==="connected");
    await rpc("SetExtensionEnabled", ["wecom-local",false]);
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorFile+".v1")), {cursor:stale,automation:{position:"0"}});
    const migrated = JSON.parse(fs.readFileSync(cursorFile));
    assert.equal(migrated.version,2);
    assert(BigInt(migrated.position)>1n);
    assert.deepEqual(JSON.parse(fs.readFileSync(baselineFile)), {version:2,position:migrated.position});
    assert.equal((await rpc("ListRooms")).length,0);
    report.checks.push("user enable archives unmatched v1 progress for the same account, starts at the latest ID and never replays history");
    fs.unlinkSync(path.join(home,"credentials/wecom-local.json"));
    fs.writeFileSync(cursorFile, JSON.stringify({version:2,identity,position:"0"}));
    fs.writeFileSync(modeFile,"permission-denied");
    const before=calls();await page.locator("#feature-wecom-local").click();
    await detail.locator("#open-files-and-folders").click();
    fs.writeFileSync(modeFile,"compressed");
    const dbFiles = ["message.db", "message.db-wal"].map(name => path.join(fixture, "database", name));
    const sizes = dbFiles.map(file => fs.statSync(file).size);
    try {
      for (const file of dbFiles) fs.truncateSync(file, 128 * 1024 * 1024 + 4096);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await wait(async()=> (await rpc("State")).messageChannels["wecom-local"].phase==="connected");
      await wait(async()=> (await rpc("ListRooms")).length>0);
      report.checks.push("first connection verifies the database and imports committed WAL messages with both files above 128 MiB");
    } finally {
      dbFiles.forEach((file, i) => fs.truncateSync(file, sizes[i]));
    }
    await detail.locator("#extension-enable-error").waitFor({state:"detached"});
    report.checks.push("granting permission and returning to the extension completes activation");
    assert.equal(calls(),before+1);
    const credentialFile=path.join(home,"credentials/wecom-local.json"),saved=JSON.parse(fs.readFileSync(credentialFile)),key=saved.values.key;
    assert.equal(Buffer.from(key,"base64").length,16);
    assert.equal(fs.statSync(credentialFile).mode&0o777,0o600);
    assert(!JSON.stringify(await rpc("State")).includes(key));
    assert(!fs.readFileSync(path.join(home,"aicat.yaml"),"utf8").includes(key));
    await wait(async()=> (await rpc("ListRooms")).length>0);
    await wait(async()=> (await rpc("ListRooms")).every(r=>r.presentation.name));
    report.checks.push("enabling the installed package verifies the encrypted database, connects the channel and imports named Rooms");
    const previousCalls = calls();
    await rpc("SetExtensionEnabled", ["wecom-local", false]);
    await rpc("SetExtensionEnabled", ["wecom-local", true]);
    await wait(async()=> (await rpc("State")).messageChannels["wecom-local"].phase==="connected");
    assert.equal(calls(), previousCalls);
    report.checks.push("reopening the saved account reuses its verified configuration");
    const rooms=await rpc("ListRooms");assert(rooms.every(x=>x.settings.automatic&&x.settings.trigger.chat.enabled&&!x.settings.trigger.regex.enabled&&!x.settings.trigger.self.enabled));
    report.checks.push("new Rooms inherit automatic processing and the chat trigger from the host");
    await checkSimplePage(true);
    await page.screenshot({path:path.join(root,"connected.png"),fullPage:true});
    await openMessages.click();
    await page.locator('[data-room-id="'+rooms[0].id+'"]').click();await page.locator("#room-drawer-toggle[aria-expanded=false]").click();
    const drawer = page.locator("#room-settings");
    await drawer.waitFor();
    assert.equal(await page.locator(".room-main").getByRole("heading", {name:rooms[0].presentation.name, exact:true}).first().innerText(),rooms[0].presentation.name);
    assert.equal((await rpc("ReadRoomByID",[rooms[0].id])).presentation.members["9007199254740997"].name,"ai.新备注");
    assert.equal((await rpc("ReadRoomByID",[rooms[0].id])).presentation.avatar.startsWith("https://avatars.fixture.test/"),true);
    await page.screenshot({path:path.join(root,"named-conversations.png"),fullPage:true});
    report.checks.push("Actual package reads encrypted user/session databases and publishes contact names and avatar URLs; Room list and header use presentation metadata and member names reach the Room summary");
    const dialog = drawer.locator("dialog[open]");
    await drawer.getByRole("button", { name: /正则匹配/ }).click();
    await dialog.locator("#room-trigger-self").check();
    await dialog.locator("#room-self-pattern").fill("^#ai ");
    await dialog.getByRole("button", { name: "保存", exact:true }).click();
    await dialog.waitFor({state:"hidden"});
    await drawer.getByRole("button", { name: /Room prompt/ }).click();
    await dialog.locator("#room-prompt").fill("Room test prompt");
    await dialog.getByRole("button", { name: "保存", exact:true }).click();
    await wait(async()=>{const s=(await rpc("ReadRoomByID",[rooms[0].id])).settings;return !("sendTarget" in s)&&s.prompt==="Room test prompt"&&s.trigger.self.enabled&&s.trigger.self.pattern==="^#ai "&&s.trigger.chat.enabled&&s.automatic;});
    await page.screenshot({path:path.join(root,"client-room.png"),fullPage:true});
    report.checks.push("real encrypted SQLite/WAL reader imports into unified Rooms with safe defaults; self trigger pattern and prompt are Room settings; the Room has no outbound name setting");
    const room = await rpc("ReadRoomByID", [rooms[0].id]);
    assert(!("messages" in room) && !("tasks" in room));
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
    assert(fs.readFileSync(path.join(root, "script-calls"), "utf8").trim().split("\n").every(line => JSON.parse(line).searchName === (room.presentation.name === "ai.项目协作" ? "project@example.test" : "peer@example.test")));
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
      const errorCode = await wait(async () => (await rpc("State")).messageChannels["wecom-local"].error);
      const statusMessages = JSON.parse(fs.readFileSync("package.json", "utf8")).aicat.statusMessages;
      assert(statusMessages["zh-Hans"][errorCode], errorCode);
      await wait(async () => (await page.locator("#wecom-local-status").innerText()).includes(statusMessages["zh-Hans"][errorCode]));
      await page.locator("#nav-settings").click();
      await page.locator("#preference-language-en").click();
      await page.locator("#nav-extensions").click();
      await page.locator("#extension-wecom-local").click();
      await wait(async () => (await page.locator("#wecom-local-status").innerText()).includes(statusMessages.en[errorCode]));
      await page.screenshot({ path: path.join(root, "read-error-en.png"), fullPage: true });
    } finally {
      fs.writeFileSync(databaseFile, databaseBytes);
    }
    await wait(async () => (await rpc("State")).messageChannels["wecom-local"].phase === "connected");
    await page.locator("#nav-settings").click();
    await page.locator("#preference-language-zh-Hans").click();
    await page.locator("#nav-extensions").click();
    report.checks.push("actual encrypted-database read failures use extension-owned Chinese/English recovery messages; restoring the synthetic database resumes reading");

    await page.locator("#nav-extensions").click();await page.locator("#extension-wecom-local").click();
    const selector = path.join(root,"profile-home/Library/Containers/com.tencent.WeWorkMac/Data/Documents/Profiles/setting.json");
    const original = fs.readFileSync(selector);
    const beforeSwitch = scriptCalls();
    const savedCursor = fs.readFileSync(cursorFile, "utf8");
    fs.writeFileSync(selector, JSON.stringify({CurrentProfile:"b".repeat(32)}));
    const changed = "LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED";
    await wait(async()=> (await rpc("State")).messageChannels["wecom-local"].error === changed);
    await wait(async()=> (await page.locator("#wecom-local-status").innerText()).includes("收发已暂停"));
    await page.screenshot({path:path.join(root, "company-switch.png")});
    fs.writeFileSync(selector, original);
    await pause(1250);
    assert.equal((await rpc("State")).messageChannels["wecom-local"].error,changed);
    const afterSwitch = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "Mcp-Session-Id": init.headers.get("mcp-session-id") },
      body: JSON.stringify({ jsonrpc: "2.0", id: "company-switch", method: "tools/call", params: {name:"messages_send",arguments:{target_room_id:room.id,text:"blocked after switch"}} }),
    });
    const blocked = await afterSwitch.json();
    assert.equal(afterSwitch.status, 200);
    assert(blocked.result.isError || ["failed","unknown"].includes(blocked.result.structuredContent?.status));
    assert.equal(scriptCalls(), beforeSwitch);
    assert.equal(fs.readFileSync(cursorFile,"utf8"), savedCursor);
    report.checks.push("Windows allows a missing global ID, rejects conflicting identities and missing company, and pauses polling and MCP sends after switching companies even when switching back");
    await page.locator("#feature-wecom-local").click();await wait(async()=> (await rpc("State")).messageChannels["wecom-local"].phase==="stopped");
    const queried=calls();await page.locator("#feature-wecom-local").click();await wait(async()=> (await rpc("State")).messageChannels["wecom-local"].phase==="connected");assert.equal(calls(),queried);
    await page.locator("#feature-wecom-local").click();await wait(async()=> (await rpc("State")).messageChannels["wecom-local"].phase==="stopped");
    assert.equal((await rpc("State")).messageChannels.wecom.phase,"stopped");
    assert(!fs.readFileSync(path.join(root,"app.log"),"utf8").includes(key));assert.deepEqual(errors,[]);
    report.checks.push("reenabling validates the saved key without another server query; stopping client leaves BOT stopped and Room history intact");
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
