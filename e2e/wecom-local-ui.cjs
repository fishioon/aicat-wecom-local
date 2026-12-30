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
async function verifyBacklog(initializer, sendScript, selector, second) {
  const base = path.join(home, "plugins/wecom-local");
  const installed = JSON.parse(fs.readFileSync(path.join(base, "current.json")));
  const entry = path.join(base, installed.directory || installed.version, "node_modules/@aicat/wecom-local/index.ts");
  const portFile = path.join(root, "backlog-endpoint");
  const host = spawn(process.env.AICAT_BUILD_BUN, ["run", entry], {
    env: {
      HOME: home, AICAT_USER_HOME: home, AICAT_STATE_DIR: path.join(home, "state/channels/wecom-local"),
      AICAT_NATIVE_INITIALIZER: initializer, AICAT_NATIVE_SEND_SCRIPT: sendScript,
      AICAT_SHARED_PROCESS: "1", AICAT_PORT_FILE: portFile, AICAT_TOKEN: "fixture",
    },
    stdio: "ignore",
  });
  try {
    await wait(() => fs.existsSync(portFile));
    const api = fs.readFileSync(portFile,"utf8") + "/v1/";
    const request = (route, token, body) => fetch(api + route, {
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      method: body ? "POST" : "GET", body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    const login = async (account_id) => {
      const response = await request("connect", "fixture", {account_id});
      assert.equal(response.status, 200);
      const session = await response.json();
      assert.equal(session.account_id, account_id);
      return session.token;
    };
    const token = await login(accountId);
    fs.writeFileSync(path.join(root,"initialization-mode"), "switched");
    fs.writeFileSync(selector, JSON.stringify({CurrentProfile:"b".repeat(32)}));
    await pause(5100);
    const backlog = await request("messages?cursor=23", token);
    assert.equal(backlog.status, 200);
    const page = await backlog.json();
    assert.equal(page.cursor, "24");
    assert.equal(page.messages[0].text.content, "received while away");
    const empty = await request("messages?cursor=24", token);
    assert.equal(empty.status, 409);
    assert.equal((await empty.json()).error, "ACCOUNT_INACTIVE");
    assert.equal((await request("disconnect", token, {})).status, 200);
    const nextToken = await login(second);
    assert.notEqual(nextToken, token);
    assert.equal((await request("messages?cursor=24", token)).status, 401);
    report.checks.push("after five seconds A still delivers its backlog before the first empty read switches accounts; B rejects A's stale session");
  } finally {
    if (host.exitCode === null && host.signalCode === null) {
      const exited = new Promise(resolve => host.once("exit",resolve));
      host.kill();
      await exited;
    }
  }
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
    fs.writeFileSync(modeFile, "compressed");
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
    const cursorDB = new DatabaseSync(path.join(home, "state/rooms.db"));
    const cursor = () => cursorDB.prepare("select cursor from channel_cursors where channel_id='wecom' and source='wecom-local' and account_id=?").get(accountId)?.cursor;
    const detail = page.locator(".extension-detail");
    const addAccount = detail.locator("#add-account");
    await addAccount.waitFor();
    assert.equal(await addAccount.innerText(), "添加账号");
    assert.equal(await detail.locator('button[id^="feature-"], #native-channel-settings, #account-triggers, [data-account]').count(), 0);
    await page.screenshot({path:path.join(root,"add-account.png"),fullPage:true});
    assert.match(await detail.innerText(), /登录企业微信/);
    fs.writeFileSync(modeFile,"missing-login");
    await addAccount.click();
    await detail.locator("#channel-initialization").filter({hasText:"登录企业微信"}).waitFor();
    assert.doesNotMatch(await detail.innerText(),/LOCAL_PROFILE_/);
    await addAccount.click();
    await detail.locator("#channel-initialization").waitFor({state:"hidden"});
    fs.writeFileSync(modeFile,"permission-denied");
    await addAccount.click();
    await detail.locator("#open-files-and-folders").waitFor();
    assert.equal(await page.locator("#notice.bad:visible").count(),0);
    assert.equal(await detail.locator("[data-account]").count(),0);
    await page.screenshot({path:path.join(root,"add-permission.png")});
    await detail.locator("#open-files-and-folders").click();
    await wait(() => JSON.parse(fs.readFileSync(osState)).filesAndFoldersOpened);
    fs.writeFileSync(modeFile,"compressed");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const id = "channel@wecom:" + accountId;
    const toggle = detail.locator(`[data-account="${id}"] [id="feature-${id}"]`);
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), "false");
    assert.equal(await detail.locator("#extension-settings-page").getAttribute("data-extension"), id);
    assert.equal(enableRequests,0);
    assert.equal(calls(),1);
    assert.equal(await detail.locator(".xd-head-top .switch").count(),0);
    assert.doesNotMatch(await detail.innerText(), /登录企业微信|群聊备注正则/);
    assert.match(await detail.innerText(), /核对账号/);
    const row = detail.locator(`[data-account="${id}"]`);
    await row.getByText("自己", {exact:true}).waitFor();
    assert.match(await row.innerText(), /企业 ID 9007199254740999/);
    await page.screenshot({path:path.join(root,"confirm-account.png")});
    report.checks.push("cancel pending login, recover file access on return, verify the account name and company without enabling");
    const advanced = detail.locator("#native-channel-settings summary");
    await advanced.click();
    const follow = detail.locator("#channel-follow_company");
    assert(await follow.isChecked());
    const directPattern = detail.locator("#channel-direct_remark_pattern");
    const groupPattern = detail.locator("#channel-group_remark_pattern");
    assert.equal(await directPattern.count(), 0);
    assert.equal(await groupPattern.inputValue(), "^ai\\.");
    await page.screenshot({path:path.join(root,"send-settings.png"),fullPage:true});
    await groupPattern.fill("[");
    assert.equal(await groupPattern.evaluate((input) => input.checkValidity()), false);
    await groupPattern.fill("^(team|lab)\\.");
    await detail.locator("#native-channel-settings button.primary").click();
    await wait(async () => (await rpc("ReadExtensionConfig",[id])).settings?.group_remark_pattern === "^(team|lab)\\.");
    assert(fs.existsSync(credentialFile));
    fs.unlinkSync(credentialFile);
    assert.equal(await groupPattern.inputValue(), "^(team|lab)\\.");
    report.checks.push("only the group send pattern remains and saves the edited regex");
    const channel = async () => (await rpc("State")).messageChannels[id];
    const enable = on => rpc("SetExtensionEnabled", [id, on]);
    await detail.locator(`[id="feature-${id}"]`).waitFor();
    report.checks.push("installed package discovers the signed-in account without a login alias");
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
    assert.equal((await channel()).username, "employee-" + accountId);
    const accountRow = detail.locator(`[data-account="${id}"]`);
    await accountRow.getByText("自己", {exact:true}).waitFor();
    assert((await accountRow.innerText()).includes("employee-" + accountId));
    assert((await accountRow.locator("button.account-name").getAttribute("title")).includes(accountId));
    report.checks.push("connect displays the member name, userid and verified company ID");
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
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + fs.readFileSync(path.join(home, "credentials/mcp-token"), "utf8").trim() };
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
    const sharedPID = (await channel()).pid;
    assert(sharedPID > 0);
    const beforeSwitch = scriptCalls();
    const savedCursor = cursor();
    const beforeQueries = calls();
    const second = String(BigInt(accountId) + 2n);
    const secondSlot = path.join(home,"state/channels/wecom-local",createHash("sha256").update(second).digest("hex"));
    fs.cpSync(path.join(fixture,"database"),path.join(root,"database-b"),{recursive:true});
    fs.writeFileSync(modeFile, "switched");
    fs.writeFileSync(selector, JSON.stringify({CurrentProfile:"b".repeat(32)}));
    await wait(async()=> (await channel()).phase === "standby");
    await wait(async()=> (await detail.innerText()).includes("收发已暂停"));
    await page.screenshot({path:path.join(root, "company-switch.png")});
    await pause(1200);
    assert.equal(calls(), beforeQueries);
    assert.equal((await channel()).pid,sharedPID);
    assert(!fs.existsSync(secondSlot));
    assert(!(await rpc("State")).messageChannels["channel@wecom:" + second]);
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
    report.checks.push("an unknown company has no account, credentials or initialization requests, and the previous account cannot send");
    await addAccount.click();
    const next = { id: "channel@wecom:" + second };
    await detail.locator(`[data-account="${next.id}"]`).waitFor();
    await wait(async () => await detail.locator("#extension-settings-page").getAttribute("data-extension") === next.id);
    assert.equal(await groupPattern.inputValue(), "^ai\\.");
    assert.equal(await follow.isChecked(), true);
    await page.screenshot({path:path.join(root,"second-account.png"),fullPage:true});
    const otherRow = detail.locator(`[data-account="${next.id}"]`);
    assert.equal(await groupPattern.isVisible(),false);
    assert.match(await otherRow.innerText(),/企业 ID 9007199254742003/);
    assert.doesNotMatch(await otherRow.innerText(), /自己|employee-/);
    await otherRow.getByRole("switch").click();
    await wait(async () => (await rpc("State")).messageChannels[next.id].phase === "connected");
    assert.equal((await rpc("State")).messageChannels[next.id].pid,sharedPID);
    assert(!(await rpc("State")).messageChannels[next.id].username);
    await page.locator("#extensions-all").click();
    await page.locator("#extension-wecom-local").click();
    await otherRow.locator('button[aria-current="true"]').waitFor();
    await accountRow.locator("button.account-name").click();
    await wait(async () => await detail.locator("#extension-settings-page").getAttribute("data-extension") === id);
    await otherRow.locator("button.account-name").click();
    await wait(async () => await detail.locator("#extension-settings-page").getAttribute("data-extension") === next.id);
    assert(await detail.locator("#account-triggers").isVisible());
    const defaults = (await rpc("State")).messageChannels[next.id].triggerDefaults;
    assert.equal(defaults.direct.prompt, "");
    assert.equal(defaults.group.prompt, "");
    report.checks.push("new accounts leave both direct and group instructions empty");
    assert.equal(await page.locator("dialog[open]").count(),0);
    report.checks.push("single and multiple accounts use the same controls and both waiting and active accounts have selectable settings");
    assert.equal((await rpc("ReadExtensionConfig", [next.id])).settings?.group_remark_pattern, undefined);
    assert.equal(cursor(), savedCursor);
    assert.equal(scriptCalls(), beforeSwitch);
    const secondCursor = () => cursorDB.prepare("select cursor from channel_cursors where channel_id='wecom' and source='wecom-local' and account_id=?").get(second)?.cursor;
    await wait(() => secondCursor() === savedCursor);
    const switches = calls();
    const switchTo = async (isB) => {
      fs.writeFileSync(modeFile, isB ? "switched" : "compressed");
      fs.writeFileSync(selector, isB ? JSON.stringify({CurrentProfile:"b".repeat(32)}) : original);
      await wait(async () => {
        const channels = (await rpc("State")).messageChannels;
        assert.equal(channels[id].pid,sharedPID);
        assert.equal(channels[next.id].pid,sharedPID);
        return channels[id].phase === (isB ? "standby" : "connected") &&
          channels[next.id].phase === (isB ? "connected" : "standby");
      });
    };
    await detail.locator(`[data-account="${id}"]`).getByText("等待切回").waitFor();
    await page.screenshot({path:path.join(root,"company-b.png"),fullPage:true});
    for (const file of ["message.db","message.db-wal"])
      fs.copyFileSync(path.join(fixture,"resumed",file),path.join(fixture,"database",file));
    await pause(1200);
    assert.equal(cursor(), savedCursor);
    await switchTo(false);
    await wait(() => cursor() === "24");
    assert.equal(secondCursor(), savedCursor);
    const failedReadStarted = performance.now();
    fs.writeFileSync(modeFile, "switched");
    fs.writeFileSync(selector, JSON.stringify({CurrentProfile:"b".repeat(32)}));
    fs.renameSync(databaseFile, databaseFile + ".offline");
    try {
      await wait(async()=> (await rpc("State")).messageChannels[next.id].phase==="connected");
      assert(performance.now() - failedReadStarted < 4000);
      assert.equal((await channel()).pid, sharedPID);
      assert.equal(cursor(), "24");
      report.checks.push("A message DB read failure checks the selected company immediately and hands off to B without waiting five seconds");
    } finally {
      fs.renameSync(databaseFile + ".offline", databaseFile);
    }
    const normalSwitchStarted = performance.now();
    await switchTo(false);
    assert(performance.now() - normalSwitchStarted >= 4500);
    report.checks.push("an idle switch back waits for the five-second identity interval and keeps the same PID");
    assert.equal(calls(), switches);
    assert.equal((await channel()).accountId, accountId);
    assert.equal(scriptCalls(), beforeSwitch);
    assert.equal((await rpc("ReadExtensionConfig", [id])).settings.group_remark_pattern, "^(team|lab)\\.");
    const entries = (await rpc("ListRooms")).filter(r=>r.accountId===accountId).flatMap(r =>
      fs.readFileSync(path.join(home,"rooms",r.id,"context/messages.log"),"utf8").trim().split("\n"));
    assert.equal(entries.filter(row => row.includes("received while away")).length,1);
    await page.screenshot({path:path.join(root,"company-a.png"),fullPage:true});
    report.checks.push("A and B repeatedly follow the client without toggles, preserve settings and resume missed messages once with separate cursors");
    await enable(false);
    await wait(async()=> (await channel()).phase==="stopped");
    assert.equal((await rpc("State")).messageChannels[next.id].pid,sharedPID);
    fs.writeFileSync(modeFile,"switched");
    fs.writeFileSync(selector,JSON.stringify({CurrentProfile:"b".repeat(32)}));
    await wait(async()=> (await rpc("State")).messageChannels[next.id].phase==="connected");
    assert.equal((await rpc("State")).messageChannels[next.id].pid,sharedPID);
    await rpc("SetExtensionEnabled",[next.id,false]);
    await wait(()=>{try {process.kill(sharedPID,0);return false;}catch(e){return e.code==="ESRCH";}});
    report.checks.push("A and B share one PID through switches and disabling the active account; stopping the last account exits the process");
    fs.writeFileSync(modeFile,"compressed");
    fs.writeFileSync(selector,original);
    await rpc("ConfigureMessageChannel",[id,{values:{follow_company:false}}]);
    await enable(true);
    fs.writeFileSync(modeFile,"switched");
    fs.writeFileSync(selector,JSON.stringify({CurrentProfile:"b".repeat(32)}));
    await wait(async()=> (await channel()).error === "ACCOUNT_REENABLE_REQUIRED");
    fs.writeFileSync(modeFile,"compressed");
    fs.writeFileSync(selector,original);
    await pause(1700);
    assert.equal((await channel()).phase,"error");
    assert.equal((await rpc("State")).messageChannels[next.id].phase,"stopped");
    report.checks.push("disabled companies stay stopped and turning off following requires manual reactivation");
    await toggle.click();await wait(async()=> (await channel()).phase==="stopped");
    const queried=calls();await toggle.click();await wait(async()=> (await channel()).phase==="connected");assert.equal(calls(),queried);
    await toggle.click();await wait(async()=> (await channel()).phase==="stopped");
    assert.equal((await rpc("ListRooms")).filter(r=>r.accountId===accountId).length, rooms.length);
    assert(!fs.readFileSync(path.join(root,"app.log"),"utf8").includes(key));assert.deepEqual(errors,[]);
    report.checks.push("reenabling validates the saved key without another server query; stopping client retains Room history");
    await verifyBacklog(initializer, sendScript, selector, second);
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
