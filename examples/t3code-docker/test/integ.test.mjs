import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium, expect } from "@playwright/test";
import { echoSettings } from "../../../packages/integration-tests/test/T3Code/fixtures/settings.ts";

const run = promisify(execFile);
const docker = async (...args) => (await run("docker", args, { timeout: 60000 })).stdout.trim();

async function freePort() {
  await using socket = createServer();
  await new Promise((resolve, reject) =>
    socket.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  return socket.address().port;
}

async function signInLink(id) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const link = /Sign in within an hour: (\S+)/.exec(await docker("logs", id))?.[1];
    if (link) return link;
    await delay(500);
  }
  throw new Error("No sign-in link in container logs");
}

test("replace the server and recover the same chat from a retained volume", async (t) => {
  const stage = "docker-" + randomUUID().slice(0, 8);
  const home = await mkdtemp(join(tmpdir(), "alchemy-docker-"));
  const env = { ...process.env, CI: "1", ALCHEMY_HOME: home };
  // Test credential delivery without forwarding a developer's real account.
  env.ANTHROPIC_API_KEY = randomUUID();
  env.CODEX_API_KEY = randomUUID();
  delete env.T3_DATA_VOLUME;
  const alchemy = async (action) => {
    t.diagnostic(action + " " + stage);
    try {
      await run("pnpm", ["exec", "alchemy", action, "--stage", stage, "--yes"], {
        env,
        timeout: 600000,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (error) {
      throw new Error((error.stdout + error.stderr).slice(-3000));
    }
  };
  const server = () => docker("ps", "-aq", "--filter", "label=t3-example.stage=" + stage);
  let volume;
  const deploy = async () => {
    const port = await freePort();
    env.T3_PORT = String(port);
    await alchemy("deploy");
    const id = await server();
    assert.match(id, /^[0-9a-f]{12}$/);
    const [info] = JSON.parse(await docker("inspect", id));
    const [image] = JSON.parse(await docker("image", "inspect", info.Image));
    for (const key of ["ANTHROPIC_API_KEY", "CODEX_API_KEY"]) {
      assert.ok(info.Config.Env.includes(key + "=" + env[key]));
      assert.ok(!image.Config.Env.some((item) => item.startsWith(key + "=")));
    }
    const mount = info.Mounts.find((m) => m.Destination === "/data");
    assert.equal(mount.Type, "volume");
    const [data] = JSON.parse(await docker("volume", "inspect", mount.Name));
    assert.equal(data.Labels?.["t3-example.stage"], stage);
    volume ??= mount.Name;
    assert.equal(mount.Name, volume);
    assert.deepEqual(info.NetworkSettings.Ports["3000/tcp"], [
      { HostIp: "127.0.0.1", HostPort: String(port) },
    ]);
    const link = await signInLink(id);
    const url = "http://127.0.0.1:" + port;
    assert.equal(new URL(link).origin, url);
    return { id, url, link };
  };
  const browser = await chromium.launch();
  try {
    const first = await deploy();
    const inside = (...args) =>
      docker("exec", "--user", "node", "-e", "HOME=/data/home", first.id, ...args);
    // Reading the server environment as node also checks the privilege drop.
    await inside(
      "sh",
      "-ec",
      String.raw`tr '\0' '\n' < /proc/$(pgrep -o -x t3)/environ | grep -qx HOME=/data/home`,
    );
    assert.match(await inside("claude", "--version"), /2\.1\.358/);
    assert.match(await inside("codex", "--version"), /0\.180\.0/);
    const agent = fileURLToPath(
      new URL(
        "../../../packages/integration-tests/test/T3Code/fixtures/agent.mjs",
        import.meta.url,
      ),
    );
    await docker("cp", agent, first.id + ":/data/agent.mjs");
    await docker("exec", first.id, "chmod", "644", "/data/agent.mjs");
    await inside(
      "node",
      "-e",
      `
      const fs = require("node:fs");
      const file = "/data/userdata/settings.json";
      const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
      Object.assign(settings, ${JSON.stringify(echoSettings("/data/agent.mjs"))});
      fs.writeFileSync(file, JSON.stringify(settings));
      fs.mkdirSync("/data/home/project");
      fs.writeFileSync("/data/home/project/marker", "kept");`,
    );
    await inside(
      "sh",
      "-ec",
      "/app/releases/*/t3 project add /data/home/project --title Reference",
    );
    const page = await browser.newPage();
    try {
      await page.goto(first.link, { waitUntil: "domcontentloaded" });
      await page.waitForURL((u) => !u.pathname.startsWith("/pair"));
    } catch {
      throw new Error("Browser could not pair with T3");
    }
    await page.goto(first.url);
    const send = async (text) => {
      await page.locator('[contenteditable="true"]').last().click();
      await page.keyboard.type(text);
      await page.keyboard.press("Enter");
      await answer(text);
    };
    const answer = (text) =>
      expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
        "Echo: " + text,
        { timeout: 30000 },
      );
    await send("before replacement");
    const route = new URL(page.url()).pathname;
    const recover = async ({ id, url }) => {
      assert.equal(await docker("exec", id, "cat", "/data/home/project/marker"), "kept");
      await page.goto(url + route);
      await answer("before replacement");
    };
    const second = await deploy();
    assert.notEqual(second.id, first.id);
    await recover(second);
    await alchemy("destroy");
    assert.equal(await server(), "");
    assert.equal(await docker("volume", "inspect", "--format", "{{.Name}}", volume), volume);
    env.T3_DATA_VOLUME = volume;
    await recover(await deploy());
    await send("after restore");
  } finally {
    await browser.close();
    await alchemy("destroy");
    assert.equal(await server(), "");
    if (volume) await docker("volume", "rm", volume);
    await rm(home, { recursive: true, force: true });
  }
});
