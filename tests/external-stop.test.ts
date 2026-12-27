// A local proxy exiting cannot mark a remote turn stopped; pending cancellation must survive and not block other work.
// The same matter must not start again beside a remote turn that may still be going, nor wait once that one is settled.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setup } from "./helpers.ts";

const home = setup("external-stop");
const available = join(home, "provider-ready");
const silent = join(home, "controller-silent");
const calls = join(home, "calls");
const ruleFile = join(home, "rules.json");
process.env.AGENT_AUTOLOOP_RULES = ruleFile;
mkdirSync(join(home, "plugins/external"), { recursive: true });
writeFileSync(
  join(home, "plugins/external/agent.ts"),
  `
export default {
  command: () => ["/bin/sh", "-c", ${JSON.stringify(`echo business >>'${calls}'; printf '{"session":"original","started":true,"external":true}\\n'; sleep 30`)}],
  cancel: () => ["/bin/sh", "-c", ${JSON.stringify(`echo control >>'${calls}'; if [ -f '${available}' ]; then printf '{"session":"original","started":true,"external":false}\\n'; elif [ -f '${silent}' ]; then exit 1; else printf '{"session":"original","started":true,"external":true}\\n'; exit 1; fi`)}],
  read(stdout, code) { const value = JSON.parse(stdout.trim() || '{}'); return {...value, ...(code !== null && {error:'cancel control'})}; },
};`,
);
writeFileSync(
  ruleFile,
  JSON.stringify({
    sources: { app: { name: "test" } },
    channels: {},
    agents: {
      remote: { name: "remote", worker: "test", use: "external", timeout: 1 },
      plain: { name: "plain", worker: "test", use: "command", command: ["/bin/echo", "done"] },
    },
    rules: [
      { name: "remote", when: { source: "app", types: ["remote"] }, to: "remote", cwd: home, prompt: "work" },
      {
        name: "matter",
        when: { source: "app", types: ["matter"] },
        to: "remote",
        cwd: home,
        prompt: "work",
        parallel: 2,
      },
      { name: "other", when: { source: "app", types: ["other"] }, to: "plain", cwd: home, prompt: "other" },
    ],
  }),
);
const hub = await import("./hub.ts");
const { createWorker } = await import("../worker/worker.ts");
const { HubError } = await import("../protocol/client.ts");

test(
  "the real kernel keeps an unconfirmed external cancellation unknown until its stop is read back",
  { skip: process.platform === "win32" },
  async () => {
    let clock = Date.now();
    hub.addKey("worker", "test");
    const worker = createWorker({
      name: "test",
      wait: 0,
      capacity: 1,
      now: () => clock,
      hub: {
        work: async (query) => {
          hub.heartbeat("test", query.running, clock);
          return {
            job: query.capacity ? hub.claimNext("test", query.claim, clock) : null,
            cancel: hub.cancels("test"),
          };
        },
        started: async (run, token, body) => hub.started(run, token, body, clock),
        result: async (run, token, body) => hub.finish(run, token, body, clock),
      },
    });

    const until = async (predicate: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 5000;
      while (!(await predicate())) {
        assert.ok(Date.now() < deadline, "worker did not settle");
        await worker.tick();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    hub.ingest("app", { id: "remote", type: "remote" }, clock);
    await until(() => {
      try {
        return readFileSync(calls, "utf8").includes("business");
      } catch {
        return false;
      }
    });
    const run = (await worker.entries())[0].run;
    hub.cancel(run, clock);
    await until(
      async () =>
        (await worker.entries()).some((entry: any) => entry.unconfirmed !== undefined) ||
        hub.stateOf(clock).runs.some((entry: any) => entry.id === run && entry.state === "cancelled"),
    );
    assert.notEqual(hub.stateOf(clock).runs.find((entry: any) => entry.id === run)!.state, "cancelled");
    clock += 6 * 60_000;
    await worker.tick();
    await until(async () => (await worker.entries()).some((entry: any) => entry.unconfirmed !== undefined));
    hub.sweep(clock);
    assert.equal(hub.stateOf(clock).runs.find((entry: any) => entry.id === run)!.state, "unknown");
    hub.ingest("app", { id: "other", type: "other" }, clock);
    await until(() => hub.stateOf(clock).runs.some((entry: any) => entry.rule === "other" && entry.state === "done"));
    writeFileSync(available, "ready");
    clock += 61_000;
    await until(() => hub.stateOf(clock).runs.find((entry: any) => entry.id === run)!.state === "cancelled");
    assert.equal(
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line === "business").length,
      1,
    );
    assert.ok(!(await worker.entries()).some((entry) => entry.run === run));
  },
);

test(
  "a silent stop controller cannot requeue a timed-out external turn before confirmation",
  { skip: process.platform === "win32" },
  async () => {
    rmSync(available, { force: true });
    writeFileSync(silent, "");
    const before = readFileSync(calls, "utf8")
      .split("\n")
      .filter((line) => line === "business").length;
    let clock = Date.now() + 24 * 60 * 60_000;
    const worker = createWorker({
      name: "test",
      wait: 0,
      capacity: 1,
      now: () => clock,
      hub: {
        work: async (query) => {
          hub.heartbeat("test", query.running, clock);
          return {
            job: query.capacity ? hub.claimNext("test", query.claim, clock) : null,
            cancel: hub.cancels("test"),
          };
        },
        started: async (run, token, body) => hub.started(run, token, body, clock),
        result: async (run, token, body) => hub.finish(run, token, body, clock),
      },
    });
    const until = async (predicate: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 5000;
      while (!(await predicate())) {
        assert.ok(Date.now() < deadline, "worker did not settle");
        await worker.tick();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    hub.ingest("app", { id: "remote-timeout", type: "remote" }, clock);
    await until(
      async () =>
        (await worker.entries()).length > 0 &&
        readFileSync(calls, "utf8")
          .split("\n")
          .filter((line) => line === "business").length ===
          before + 1,
    );
    const run = (await worker.entries())[0].run;
    clock += 61_000;
    await until(
      async () =>
        (await worker.entries()).some((entry) => entry.unconfirmed !== undefined) ||
        hub.stateOf(clock).runs.find((entry) => entry.id === run)!.state !== "claimed",
    );
    assert.ok(
      (await worker.entries()).some((entry) => entry.unconfirmed !== undefined),
      "unconfirmed timeout must retain its execution record",
    );
    clock += 6 * 60_000;
    await worker.tick();
    await until(async () => {
      const entry = (await worker.entries()).find((entry) => entry.run === run);
      return !entry || entry.unconfirmed !== undefined;
    });
    assert.ok((await worker.entries()).some((entry) => entry.run === run && entry.unconfirmed !== undefined));
    hub.sweep(clock);
    assert.equal(hub.stateOf(clock).runs.find((entry) => entry.id === run)!.state, "unknown");
    writeFileSync(available, "ready");
    clock += 61_000;
    await until(() => hub.stateOf(clock).runs.find((entry) => entry.id === run)!.state === "queued");
    assert.match(hub.stateOf(clock).runs.find((entry) => entry.id === run)!.error, /超过/);
    assert.equal(
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line === "business").length,
      before + 1,
    );
  },
);

test(
  "the same matter waits for a lost external turn, and goes on once its stop is read back or the owner lets it go",
  { skip: process.platform === "win32" },
  async () => {
    let clock = Date.now() + 48 * 60 * 60_000;
    const runOf = (id: number) => hub.stateOf(clock).runs.find((entry: any) => entry.id === id)!;
    for (const left of hub.stateOf(clock).runs.filter((entry: any) => entry.state === "queued"))
      hub.cancel(left.id, clock);
    const worker = createWorker({
      name: "test",
      wait: 0,
      capacity: 1,
      now: () => clock,
      hub: {
        work: async (query) => {
          hub.heartbeat("test", query.running, clock);
          return {
            job: query.capacity ? hub.claimNext("test", query.claim, clock) : null,
            cancel: hub.cancels("test"),
          };
        },
        started: async (run, token, body) => hub.started(run, token, body, clock),
        result: async (run, token, body) => {
          try {
            return hub.finish(run, token, body, clock);
          } catch (error) {
            // What the HTTP door answers once the owner has let the run go.
            throw new HubError(401, String(error));
          }
        },
      },
    });
    const until = async (what: string, predicate: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 10_000;
      while (!(await predicate())) {
        assert.ok(Date.now() < deadline, what);
        await worker.tick();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const business = () =>
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line === "business").length;
    const entryOf = async (run: number) => (await worker.entries()).find((entry) => entry.run === run);
    const runFor = (event: number) =>
      hub.stateOf(clock).runs.findLast((entry: any) => entry.rule === "matter" && entry.state === "queued") ??
      assert.fail(`event ${event} has no queued run`);

    for (const settled of ["result", "owner"]) {
      rmSync(available, { force: true });
      const before = business();
      hub.ingest("app", { id: `${settled}-1`, type: "matter", subject: "#1" }, clock);
      await until("the first turn starts", async () => business() === before + 1 && !!(await worker.entries()).length);
      const { run } = (await worker.entries())[0];
      await until("the hub is told it's external", async () => !!(await entryOf(run))?.externalReported);
      hub.cancel(run, clock);
      await until("its stop is unconfirmed", async () => (await entryOf(run))?.unconfirmed !== undefined);
      const again = runFor(hub.ingest("app", { id: `${settled}-2`, type: "matter", subject: "#1" }, clock).event).id;

      clock += 6 * 60_000;
      await worker.tick();
      hub.sweep(clock);
      assert.equal(runOf(run).state, "unknown");
      const { cards } = hub.stateOf(clock);
      assert.ok(cards.some((card: any) => /没有回音.*同一事项先等着/.test(card.text)));
      hub.ingest("app", { id: `${settled}-other`, type: "other" }, clock);
      const others = () => hub.stateOf(clock).runs.filter((entry: any) => entry.rule === "other");
      await until("unrelated work goes on", () => others().every((entry: any) => entry.state === "done"));
      for (let round = 0; round < 5; round++) await worker.tick();
      assert.equal(runOf(again).state, "queued", "the same matter is not started beside it");
      assert.equal(business(), before + 1);

      if (settled === "result") {
        writeFileSync(available, "ready");
        clock += 61_000;
        await until("its stop is read back", () => runOf(run).state === "cancelled");
      } else hub.cancel(run, clock);
      assert.equal(runOf(run).state, "cancelled");
      await until("the same matter goes on", () => business() === before + 2);
      assert.equal(runOf(again).state, "claimed");

      writeFileSync(available, "ready");
      hub.cancel(again, clock);
      clock += 61_000;
      await until("nothing is left", async () => {
        clock += 1000;
        return (await worker.entries()).length === 0;
      });
      assert.equal(runOf(again).state, "cancelled");
    }
  },
);
