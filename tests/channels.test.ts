// The channels that ship and the webhook adapter. No real listener runs here: only one can hold an app's card clicks.
// Failure cases: a first send uses a key that changes with the version, or an update sends a new message; a failed send
// isn't reported; a click that isn't a card's is taken; a card's options don't show while it's open or still show after;
// long plans bury the decision or a closed card's outcome; project labels confuse answers from different cards;
// the listener dying isn't started again, or a listener that can't start takes the whole hub down. A GitHub webhook with
// a bad signature, or with none, is taken; what isn't an identifier reaches the subject; a ping makes an event;
// replacement tokens in card text rewrite a webhook template. A settled card Feishu won't let the bot change stays at the
// version before the answer; an open one is sent again with buttons that don't count.
// A slow CLI call must not block the hub's HTTP loop while looking up a user, sending or updating a card.
// An ask card that only takes choices loses the account someone would type; words without a choice must still answer.
// Clicking an option doesn't carry what's typed in the box; saying so only in the placeholder hides it while typing.
// A U+2028 or U+2029 in what someone typed, which JSON leaves as it is, cuts the click's line and loses the click.
// Older lark-cli releases reject `--content -`, so a first card must not depend on that stdin convention.
// Switching to the upstream card must restore its full text and visible answer form without changing callback identity.
// A card lark-cli won't send is reported as the reason and the next step, on either exit code, not as the CLI's JSON;
// the bot lacking a permission isn't sent to sign in again, which can't grant it.
// Feishu still counting an old connection of the app makes lark-cli refuse every listener for hours: retried every ten
// seconds, unexplained, that floods the log and hides that clicks aren't arriving; waiting it out mustn't hold up stopping.
// A transient hub failure while acknowledging an update or a newly sent card stops the whole webhook channel before it can
// take the next card, or makes the hub report a message that was sent as failed.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import feishu, { render, withPresentation } from "../plugins/feishu/channel.ts";
import webhook from "../plugins/webhook/channel.ts";
import github from "../plugins/github/source.ts";
import type { Card } from "../host/channels.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-autoloop-channels-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const base: Card = {
  id: 5,
  version: 1,
  ref: null,
  kind: "ask",
  state: "open",
  title: "要不要删",
  text: "占了 10 GB",
  options: ["删", "留着"],
  recommend: 1,
  choice: null,
  answer: null,
  result: null,
  link: "https://hub.test/c/x",
};

test("feishu: upstream cards use project headings but retain full text and visible text answers", () => {
  const input = { ...base, rule: "shop-check", text: "简短结论\n\n## 详情\n完整方案" };
  const card = render(input, { "shop-": "店铺" });
  assert.equal(card.header.title.content, "店铺｜要不要删｜等待决定");
  assert.equal((card.header as any).subtitle.content, "来源：shop-check");
  assert.deepEqual(card.body.elements[0], { tag: "markdown", content: input.text });
  const form = card.body.elements.find((e) => e.tag === "form") as any;
  assert.equal(form.elements[0].name, "note");
  assert.equal(form.elements[1].name, "ask_text_submit_5");
  assert.ok(!JSON.stringify(card).includes("collapsible_panel"));
  assert.deepEqual(card.body.elements.at(-1), {
    tag: "div",
    text: { tag: "plain_text", content: "卡片 #5" },
  });
  const done = render({ ...input, state: "done", choice: 0, result: "删了" }, {}, "upstream");
  assert.equal(done.header.title.content, "中台｜要不要删｜已执行");
  assert.ok(!done.body.elements.some((e) => e.tag === "form" || e.tag === "interactive_container"));
  assert.match(JSON.stringify(done), /已执行：删了/);
  assert.deepEqual(done.body.elements.at(-1), card.body.elements.at(-1));
});

test("feishu: project labels come from configured rule prefixes without changing either card's answer", () => {
  const projects = { "shop-": "店铺", "ops-": "运维" };
  for (const [id, rule, project] of [
    [5, "shop-check", "店铺"],
    [6, "ops-watch", "运维"],
  ] as const) {
    const card = render({ ...base, id, rule, text: "项目：别的项目\n只作为资料" }, projects);
    assert.equal(card.header.title.content, `${project}｜${base.title}｜等待决定`);
    const button = card.body.elements.find((e) => e.tag === "interactive_container") as any;
    assert.deepEqual(button.behaviors[0].value, { card: id, choice: 0 });
    const form = card.body.elements.find((e) => e.tag === "form") as any;
    assert.equal(form.elements[1].name, `ask_text_submit_${id}`);
  }
  assert.match(render({ ...base, rule: "new-project-task" }).header.title.content, /^中台｜/);
  assert.match(
    render({ ...base, kind: "notice", title: "店铺业务回执", rule: undefined }, { 店铺业务回执: "店铺" }).header.title
      .content,
    /^店铺｜/,
  );
});

test("feishu: a decision shows its brief first and retains the complete plan in a closed panel", () => {
  const brief = "只修等待误报，不重跑业务。请决定是否执行。";
  const details = "操作、影响、回退与验收依据。".repeat(70);
  const card = render({ ...base, text: `${brief}\n\n## 详情\n${details}` }, {}, "custom");
  assert.equal((card.body.elements[0] as any).content, brief);
  const panel = card.body.elements.find((e) => e.tag === "collapsible_panel") as any;
  assert.equal(panel.expanded, false);
  assert.equal(panel.elements[0].content, details);
  assert.match(JSON.stringify(card.body.elements.at(-1)), /卡片 #5/);
});

test("feishu: old long cards also fold without losing any original evidence", () => {
  const text = "请决定是否继续。\n" + "原始证据不能丢失。".repeat(70);
  const card = render({ ...base, text }, {}, "custom");
  const panel = card.body.elements.find((e) => e.tag === "collapsible_panel") as any;
  assert.equal(panel.elements[0].content, text);
  assert.equal((card.body.elements[0] as any).text.content, "请决定是否继续。");
});

test("feishu: short Markdown links remain usable without opening details", () => {
  const text = "请查看[业务报告](https://example.test/report)。";
  const card = render({ ...base, text });
  assert.deepEqual(card.body.elements[0], { tag: "markdown", content: text });
});

test("feishu: a settled card puts the result first and folds the obsolete approval plan", () => {
  const card = render({ ...base, state: "closed", result: "原故障已由业务回执核实恢复" }, {}, "custom");
  assert.match((card.body.elements[0] as any).content, /不用决定了：原故障已由业务回执核实恢复/);
  const panel = card.body.elements.find((e) => e.tag === "collapsible_panel") as any;
  assert.equal(panel.expanded, false);
  assert.equal(panel.elements[0].content, base.text);
  assert.ok(!card.body.elements.some((e) => e.tag === "interactive_container" || e.tag === "form"));
  assert.match(card.header.title.content, /已结束$/);
});

// A custom plan must reach the asking thread as text, never as option zero or an empty answer.
test("feishu: other plans stay collapsed until needed and disappear after answering", () => {
  const open = render(base, {}, "custom");
  const form = open.body.elements.find((e) => e.tag === "form") as any;
  assert.ok(form, "an ask offers a free-text answer");
  const panel = form.elements[0];
  assert.equal(panel.tag, "collapsible_panel");
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content, "其他方案：我来说明");
  assert.equal(panel.elements[0].name, "answer");
  assert.equal(panel.elements[1].name, "custom_answer_submit_5");
  assert.equal(
    render({ ...base, state: "decided" }).body.elements.some((e) => e.tag === "form"),
    false,
  );
});

test("feishu: submitting another plan carries the owner's literal text without choosing a preset", async () => {
  const lark = join(dir, "lark-cli-custom-answer");
  const events = [
    { action_name: "custom_answer_submit_5", form_value: JSON.stringify({ answer: "   " }) },
    {
      action_name: "custom_answer_submit_5",
      form_value: JSON.stringify({ answer: "先保留旧入口，改用备用来源。\n不要重发旧消息。" }),
    },
  ].map((event) => JSON.stringify({ ...event, action_value: "", operator_id: "ou_me", message_id: "om_5" }));
  writeFileSync(
    lark,
    `#!/bin/sh\ncase "$*" in\n *"event consume"*)\n${events.map((line) => "printf '%s\\n' '" + line.replaceAll("'", "'\\''") + "'").join("\n")}\nexec sleep 30 ;;\n *) cat >/dev/null; echo '{"ok":true}' ;;\nesac\n`,
  );
  chmodSync(lark, 0o755);
  const stop = new AbortController();
  const answers: unknown[][] = [];
  let received = () => {};
  const done = new Promise<void>((resolve) => (received = resolve));
  const hub = {
    async nextCard() {
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      stop.abort();
      return { card: null };
    },
    async answer(...args: unknown[]) {
      answers.push(args);
      received();
      return { changed: true };
    },
  };
  await feishu({ hub: hub as any, options: { user: "ou_me", lark }, log: () => {}, signal: stop.signal });
  assert.deepEqual(answers, [
    [5, { by: "ou_me", ref: "om_5", text: "先保留旧入口，改用备用来源。\n不要重发旧消息。" }],
  ]);
});

test("a card says which rule or task it came from, in every state, unless its title already does", () => {
  const from = (card: Card) => (render(card).header as any).subtitle?.content;
  assert.equal(from({ ...base, rule: "开源站每日巡检" }), "来源：开源站每日巡检");
  assert.equal(
    from({ ...base, rule: "开源站每日巡检", state: "done", choice: 0, result: "删了" }),
    "来源：开源站每日巡检",
  );
  assert.equal(from(base), undefined, "the hub's own cards name no rule");
  assert.equal(from({ ...base, kind: "notice", rule: "AIHOT 告警", title: "AIHOT 告警" }), undefined);
});

test("feishu: both styles use the display-only label and recovery controls without changing the card", () => {
  for (const style of ["upstream", "custom"] as const) {
    const input = {
      ...base,
      rule: "project-diagnose",
      sourceLabel: "项目诊断",
      choiceOffset: 100,
      hideTextAnswer: true,
    };
    const original = structuredClone(input);
    const card = render(input, {}, style);
    assert.equal(card.header.subtitle?.content, "来源：项目诊断");
    assert.deepEqual(input, original);
    assert.ok(card.body.elements.every((element) => element.tag !== "form"));
    const option = card.body.elements.find((element) => element.tag === "interactive_container") as any;
    assert.deepEqual(option.behaviors[0].value, { card: base.id, choice: 100 });
    const ordinary = render({ ...base, rule: "project-diagnose" }, {}, style);
    assert.equal(ordinary.header.subtitle?.content, "来源：project-diagnose");
  }
});

test("feishu: a local presentation failure is reported for that card and the next card can still be sent", async () => {
  const lark = join(dir, "lark-cli-presentation");
  writeFileSync(
    lark,
    `#!/bin/sh
if [ "$1" = event ]; then exec sleep 30; fi
echo '{"ok":true,"data":{"message_id":"ordinary-message"}}'
`,
    { mode: 0o700 },
  );
  const stop = new AbortController();
  const cards = [
    { ...base, id: 17 },
    { ...base, id: 18 },
  ];
  const failed: unknown[][] = [];
  const delivered: unknown[][] = [];
  await withPresentation(
    {
      hub: {
        nextCard: async () => {
          const card = cards.shift() ?? null;
          if (!card) stop.abort();
          return { card };
        },
        failed: async (...args) => failed.push(args),
        delivered: async (...args) => {
          delivered.push(args);
          stop.abort();
        },
        answer: async () => {
          throw new Error("the fixture sends no clicks");
        },
      },
      options: { user: "ou_me", lark },
      log: () => {},
      signal: stop.signal,
    },
    (card, display) => {
      if (card.id === 17) throw new Error("local presentation unavailable");
      return display(card);
    },
  );
  assert.deepEqual(failed, [[17, 1, "Error: local presentation unavailable"]]);
  assert.deepEqual(delivered, [[18, 1, "ordinary-message"]]);
});

test("a card shows its options while it's open, and what became of it after", () => {
  const open = render(base);
  const blocks = open.body.elements.filter((e) => e.tag === "interactive_container") as any[];
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[1].behaviors[0].value, { card: 5, choice: 1 });
  assert.equal(blocks[1].border_color, "blue", "what's recommended stands out");
  const said = (card: Card) => JSON.stringify(render(card).body.elements);
  assert.match(said({ ...base, state: "decided", choice: 1 }), /你选了「留着」，已记录/);
  assert.ok(!said({ ...base, state: "decided", choice: 1 }).includes("callback"));
  assert.match(said({ ...base, state: "done", choice: 0, result: "删了" }), /你选了「删」。已执行：删了/);
  assert.match(said({ ...base, state: "decided", answer: "归档" }), /你选了「归档」/);
  assert.match(said({ ...base, state: "closed", result: "问题自己好了" }), /不用决定了：问题自己好了/);
  assert.match(said({ ...base, kind: "notice", state: "closed", options: [], result: "已处理" }), /已处理/);
  const noticeOpen = JSON.stringify(render({ ...base, kind: "notice", options: [] }).body.elements);
  assert.ok(noticeOpen.includes('"tag":"form"'), "a notice can take a line of your own");
  assert.ok(noticeOpen.includes("handling_note_submit_5"), "the submit button carries the card's number");
  assert.ok(noticeOpen.includes('"name":"note"'), "the form's field has a name, so its words come back");
  assert.ok(
    noticeOpen.includes('"form_action_type":"submit"'),
    "the way a Feishu 2.0 card marks a form's submit button",
  );
  const askOpen = JSON.stringify(render(base).body.elements);
  assert.ok(askOpen.includes("ask_text_submit_5"), "an ask card can take words too, not only a choice");
  assert.ok(askOpen.includes('"name":"note"'), "the ask form's field has a name, so its words come back");
  const box = (render(base).body.elements as any[]).find((e) => e.tag === "form").elements[0];
  assert.match(box.label.content, /提交文字/, "the label, still there while typing, says how the words are sent");
  assert.match(box.label.content, /点选项不会带上/, "and that an option click leaves them behind");
  assert.ok(
    !said({ ...base, state: "decided", choice: 1 }).includes('"tag":"form"'),
    "a settled ask card has no form left to submit",
  );
  assert.match(
    said({ ...base, kind: "notice", state: "closed", options: [], result: "已处理", answer: "清了 3GB" }),
    /处理说明：清了 3GB/,
  );
  assert.ok(!said({ ...base, kind: "notice", state: "closed", options: [], result: "已处理" }).includes("处理说明"));
});

test("feishu CLI calls leave the HTTP loop available", async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const lark = join(dir, "async-lark");
  writeFileSync(
    lark,
    `#!${process.execPath}
if (process.argv[2] === 'event') { setInterval(() => {}, 1000); }
else {
  (async () => {
    if (process.argv[2] !== 'auth') for await (const chunk of process.stdin) {}
    await fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(2000) });
    console.log(JSON.stringify({ ok: true, identities: { user: { openId: 'ou_me' } }, data: { message_id: 'om_5' } }));
  })().catch(() => process.exit(1));
}
`,
    { mode: 0o755 },
  );
  const stop = new AbortController();
  const cards = [base, { ...base, version: 2, ref: "om_5" }];
  let delivered = 0;
  const failed: unknown[] = [];
  const hub = {
    async nextCard() {
      const card = cards.shift() ?? null;
      if (!card) stop.abort();
      return { card };
    },
    async delivered() {
      delivered++;
    },
    async failed(...args: unknown[]) {
      failed.push(args);
    },
  };
  try {
    await feishu({ hub: hub as any, options: { lark }, log: () => {}, signal: stop.signal });
    assert.deepEqual(failed, []);
    assert.equal(delivered, 2);
    assert.equal(requests, 3, "user lookup, send and patch each allowed HTTP to respond");
  } finally {
    stop.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("feishu: a lark-cli that can't be started is said, not left to take the hub down", async () => {
  const stop = new AbortController();
  const lines: string[] = [];
  const hub = { nextCard: () => new Promise((resolve) => setTimeout(() => resolve({ card: null }), 5)) };
  const log = (line: string) => {
    lines.push(line);
    stop.abort();
  };
  // Returning shows the listener's loop went on past the failure, to where it would start again. Without the time limit
  // a crash, which the test runner catches, would leave this waiting for good.
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]);
  await feishu({ hub: hub as any, options: { user: "ou_me", lark: join(dir, "not-there") }, log, signal });
  assert.match(lines[0] ?? "", /ENOENT/);
});

test("feishu: a listener Feishu refuses for another connection is explained and tried again slowly", async () => {
  const calls = join(dir, "lark-refused.log");
  const lark = join(dir, "lark-cli-refused");
  writeFileSync(
    lark,
    `#!/bin/sh
case "$*" in
  *"event consume"*)
    echo consume >> "${calls}"
    echo "Error: failed_precondition: another event bus is already connected to this app (1 remote event connection(s) detected via API)" >&2
    exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const stop = new AbortController();
  const lines: string[] = [];
  const hub = {
    nextCard: () => new Promise((resolve) => stop.signal.addEventListener("abort", () => resolve({ card: null }))),
  };
  setTimeout(() => stop.abort(), 1_500);
  const started = Date.now();
  await feishu({
    hub: hub as any,
    options: { user: "ou_me", lark },
    log: (line) => lines.push(line),
    signal: stop.signal,
  });
  assert.ok(Date.now() - started < 4_000, "stopping doesn't wait out the pause before the next try");
  assert.equal(readFileSync(calls, "utf8"), "consume\n");
  const said = lines.join("\n");
  assert.match(said, /卡片点击收不到/);
  assert.match(said, /1 分钟后再试/);
  assert.doesNotMatch(said, /10 seconds/);
});

test("feishu: a first card works without lark-cli's stdin content convention", async () => {
  const lark = join(dir, "lark-cli-no-stdin-content");
  writeFileSync(
    lark,
    `#!/bin/sh
case "$*" in
  *"event consume"*) exec sleep 30 ;;
  *"+messages-send"*)
    previous=
    content=
    for argument do
      if [ "$previous" = "--content" ]; then content=$argument; break; fi
      previous=$argument
    done
    printf '%s' "$content" > "${join(dir, "upstream-content.json")}"
    case "$content" in
      \{*) echo '{"ok":true,"data":{"message_id":"om_5"}}' ;;
      *) exit 1 ;;
    esac ;;
esac
`,
    { mode: 0o755 },
  );
  const stop = new AbortController();
  const cards: (Card | null)[] = [base];
  const delivered: unknown[][] = [];
  const failed: unknown[][] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      delivered.push(args);
      return {};
    },
    async failed(...args: unknown[]) {
      failed.push(args);
      return {};
    },
  };
  await feishu({
    hub: hub as any,
    options: { user: "ou_me", lark },
    log: () => {},
    signal: stop.signal,
  });
  const content = JSON.parse(readFileSync(join(dir, "upstream-content.json"), "utf8"));
  assert.equal(content.header.title.content, "中台｜要不要删｜等待决定");
  assert.equal(content.body.elements.at(-2).name, "ask_text_5");
  assert.equal(content.body.elements.at(-1).text.content, "卡片 #5");
  assert.deepEqual(failed, []);
  assert.deepEqual(delivered, [[5, 1, "om_5"]]);
});

test("feishu: sends once per card, updates in place, reports failure, and only real clicks count", async () => {
  const log = join(dir, "lark.log");
  const lark = join(dir, "lark-cli");
  // A stand-in for lark-cli: records each call; `event consume` prints two clicks and waits to be stopped.
  writeFileSync(
    lark,
    `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *"event consume"*)
    echo '{"action_value":"{\\"card\\":5,\\"choice\\":1}","operator_id":"ou_me","message_id":"om_5"}'
    echo '{"action_value":"{\\"other\\":1}","operator_id":"ou_me","message_id":"om_5"}'
    exec sleep 30 ;;
  *fail-me*) exit 1 ;;
  *) cat > /dev/null; echo '{"ok":true,"data":{"message_id":"om_5"}}' ;;
esac
`,
  );
  chmodSync(lark, 0o755);
  const stop = new AbortController();
  const cards: (Card | null)[] = [
    base,
    { ...base, version: 2, ref: "om_5", state: "decided", choice: 1 },
    { ...base, id: 6, title: "fail-me", ref: null },
  ];
  const calls: unknown[][] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      await new Promise((resolve) => setTimeout(resolve, 150));
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      calls.push(["delivered", ...args]);
      return {};
    },
    async failed(...args: unknown[]) {
      calls.push(["failed", args[0], args[1]]);
      return {};
    },
    async answer(...args: unknown[]) {
      calls.push(["answer", ...args]);
      return { changed: true };
    },
  };
  // A card that can't be sent: lark-cli is told to fail by the words in it.
  writeFileSync(
    lark,
    readFileSync(lark, "utf8").replace(
      "*fail-me*) exit 1 ;;",
      '*+messages-send*) case "$*" in *fail-me*) exit 1 ;; esac; echo \'{"ok":true,"data":{"message_id":"om_5"}}\' ;;',
    ),
  );
  await feishu({ hub: hub as any, options: { user: "ou_me", lark }, log: () => {}, signal: stop.signal });
  const lines = readFileSync(log, "utf8").trim().split("\n");
  const sends = lines.filter((l) => l.includes("+messages-send"));
  assert.ok(sends[0].includes("--idempotency-key agent-autoloop-card-5"), "the key doesn't change with the version");
  assert.ok(sends[0].includes("--user-id ou_me"));
  assert.ok(
    lines.some((l) => l.includes("messages patch --message-id om_5")),
    "an update changes the message that was sent",
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "delivered" && c[2] === 1),
    ["delivered", 5, 1, "om_5"],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "delivered" && c[2] === 2),
    ["delivered", 5, 2, "om_5"],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "failed"),
    ["failed", 6, 1],
  );
  assert.deepEqual(
    calls.filter((c) => c[0] === "answer"),
    [["answer", 5, { choice: 1, by: "ou_me", ref: "om_5" }]],
  );
});

test("feishu: a card lark-cli won't send says why and what to do, not the CLI's error body", async () => {
  const lark = join(dir, "lark-cli-refused-send");
  // A stand-in for lark-cli: the bot missing a permission comes back on stderr with exit 1, a bad request as an error
  // body with 0.
  writeFileSync(
    lark,
    `#!/bin/sh
case "$*" in
  *"event consume"*) exec sleep 30 ;;
  *+messages-send*)
    case "$*" in
      *card-expired-token*)
        echo '{"ok":false,"identity":"bot","error":{"type":"authorization","subtype":"missing_scope","message":"app lacks im:message:send_as_bot","console_url":"https://open.feishu.cn/app/cli_x/auth"}}' >&2
        exit 1 ;;
      *card-bad-field*)
        echo '{"ok":false,"error":{"type":"invalid_request","message":"msg_type is required"}}'
        exit 0 ;;
    esac ;;
esac
`,
    { mode: 0o755 },
  );
  const stop = new AbortController();
  const cards: (Card | null)[] = [
    { ...base, title: "card-expired-token" },
    { ...base, id: 6, title: "card-bad-field" },
  ];
  const failed: unknown[][] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      stop.abort();
      return { card: null };
    },
    async failed(...args: unknown[]) {
      failed.push(args);
      return {};
    },
  };
  const lines: string[] = [];
  await feishu({
    hub: hub as any,
    options: { user: "ou_me", lark },
    log: (line) => lines.push(line),
    signal: stop.signal,
  });
  const said = failed.map((call) => String(call[2]));
  assert.match(said[0] ?? "", /授权/, "a missing permission is named as one");
  assert.match(said[0] ?? "", /开发者后台.*https:\/\/open\.feishu\.cn\/app\/cli_x\/auth/, "and says where to grant it");
  assert.doesNotMatch(said[0] ?? "", /auth login/, "signing in again doesn't give the bot a permission");
  assert.match(said[0] ?? "", /app lacks im:message:send_as_bot/, "lark-cli's own reason survives");
  assert.match(said[1] ?? "", /msg_type is required/, "an error body with exit 0 is a failure too");
  assert.doesNotMatch(said.join("\n"), /\{"ok":false/, "no raw JSON in what the hub records");
  assert.match(lines.join("\n"), /card 5 not sent: .*开发者后台/, "the log says the same");
});

test("feishu: U+2028 and U+2029 in a handling note don't lose the click", async () => {
  const lark = join(dir, "lark-cli-separators");
  writeFileSync(
    lark,
    `#!/bin/sh
case "$*" in
  *"event consume"*)
    echo '{"action_name":"handling_note_submit_8","action_value":"","form_value":"{\\"note\\":\\"第一行 第二行 第三行\\"}","operator_id":"ou_me","message_id":"om_8"}'
    exec sleep 30 ;;
  *) cat > /dev/null; echo '{"ok":true,"data":{"message_id":"om_8"}}' ;;
esac
`,
  );
  chmodSync(lark, 0o755);
  const stop = new AbortController();
  const answers: unknown[][] = [];
  let answered = () => {};
  const click = new Promise<void>((resolve) => (answered = resolve));
  const hub = {
    async nextCard() {
      // Until the click comes, however busy this machine is, or until it's clear it won't.
      await Promise.race([click, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      stop.abort();
      return { card: null };
    },
    async answer(...args: unknown[]) {
      answers.push(args);
      answered();
      return { changed: true };
    },
  };
  await feishu({ hub: hub as any, options: { user: "ou_me", lark }, log: () => {}, signal: stop.signal });
  assert.deepEqual(answers, [[8, { choice: 0, by: "ou_me", ref: "om_8", text: "第一行 第二行 第三行" }]]);
});

test("feishu: a form submit carries the handling note, and the button's name finds its card", async () => {
  const log = join(dir, "lark-note.log");
  const lark = join(dir, "lark-cli-note");
  // A form submit has an empty action_value: the card's number is in the button's name, the note in form_value.
  writeFileSync(
    lark,
    `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *"event consume"*)
    echo '{"action_name":"handling_note_submit_7","action_tag":"button","action_value":"","form_value":"{\\"note\\":\\"已回他，下周发视频\\"}","operator_id":"ou_me","message_id":"om_7"}'
    echo '{"action_name":"handling_note_submit_7","action_value":"{\\"card\\":7,\\"choice\\":0}","operator_id":"ou_me","message_id":"om_7"}'
    exec sleep 30 ;;
  *) cat > /dev/null; echo '{"ok":true,"data":{"message_id":"om_7"}}' ;;
esac
`,
  );
  chmodSync(lark, 0o755);
  const stop = new AbortController();
  const cards: (Card | null)[] = [{ ...base, id: 7, kind: "notice", options: [], ref: "om_7" }];
  const calls: unknown[][] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      await new Promise((resolve) => setTimeout(resolve, 150));
      stop.abort();
      return { card: null };
    },
    async delivered() {
      return {};
    },
    async failed() {
      return {};
    },
    async answer(...args: unknown[]) {
      calls.push(["answer", ...args]);
      return { changed: true };
    },
  };
  await feishu({ hub: hub as any, options: { user: "ou_me", lark }, log: () => {}, signal: stop.signal });
  assert.deepEqual(
    calls.filter((c) => c[0] === "answer"),
    [
      ["answer", 7, { choice: 0, by: "ou_me", ref: "om_7", text: "已回他，下周发视频" }],
      ["answer", 7, { choice: 0, by: "ou_me", ref: "om_7" }],
    ],
    "a submitted note and a plain click both count, the click with no empty text",
  );
});

test("feishu: an ask card's text form answers with the words and no choice", async () => {
  const log = join(dir, "lark-free.log");
  const lark = join(dir, "lark-cli-free");
  // A free-text submit has no choice: the words are the answer, and an empty one answers nothing.
  writeFileSync(
    lark,
    `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *"event consume"*)
    echo '{"action_name":"ask_text_submit_7","action_tag":"button","action_value":"","form_value":"{\\"note\\":\\"账号 test-ops 密码 s3cret\\"}","operator_id":"ou_me","message_id":"om_7"}'
    echo '{"action_name":"ask_text_submit_7","action_tag":"button","action_value":"","form_value":"{\\"note\\":\\"   \\"}","operator_id":"ou_me","message_id":"om_7"}'
    exec sleep 30 ;;
  *) cat > /dev/null; echo '{"ok":true,"data":{"message_id":"om_7"}}' ;;
esac
`,
  );
  chmodSync(lark, 0o755);
  const stop = new AbortController();
  const cards: (Card | null)[] = [{ ...base, id: 7, ref: "om_7" }];
  const calls: unknown[][] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      await new Promise((resolve) => setTimeout(resolve, 150));
      stop.abort();
      return { card: null };
    },
    async delivered() {
      return {};
    },
    async failed() {
      return {};
    },
    async answer(...args: unknown[]) {
      calls.push(["answer", ...args]);
      return { changed: true };
    },
  };
  await feishu({ hub: hub as any, options: { user: "ou_me", lark }, log: () => {}, signal: stop.signal });
  assert.deepEqual(
    calls.filter((c) => c[0] === "answer"),
    [["answer", 7, { by: "ou_me", ref: "om_7", text: "账号 test-ops 密码 s3cret" }]],
    "the words count without a choice, and an empty submit doesn't answer",
  );
});

test("a webhook channel posts words and the link once, and has nothing to do for an update", async () => {
  const seen: any[] = [];
  const target = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      seen.push(JSON.parse(text));
      res.statusCode = seen.length === 2 ? 500 : 200;
      res.end();
    });
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const stop = new AbortController();
  const literal = '$& $` $\' {text} "},"admin":true';
  const cards: Card[] = [
    { ...base, text: literal },
    { ...base, version: 2, ref: "sent-5", state: "decided", choice: 0 },
    { ...base, id: 7 },
  ];
  const calls: unknown[][] = [];
  const logged: string[] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      calls.push(["delivered", ...args]);
      if (args[1] === 2) throw new Error("hub briefly unavailable");
      return {};
    },
    async failed(...args: unknown[]) {
      calls.push(["failed", args[0], args[1]]);
      return {};
    },
    async answer() {
      return {};
    },
  };
  await webhook({
    hub: hub as any,
    options: {
      url: `http://127.0.0.1:${(target.address() as AddressInfo).port}`,
      body: { msgtype: "text", text: { content: "{text}" } },
    },
    log: (line: string) => logged.push(line),
    signal: stop.signal,
  });
  target.close();
  assert.equal(seen.length, 2);
  assert.equal(seen[0].text.content, `${base.title}\n\n${literal}\n\n1. 删\n2. 留着\n\n${base.link}`);
  assert.match(seen[0].text.content, /要不要删[\s\S]*1\. 删[\s\S]*https:\/\/hub\.test\/c\/x/);
  assert.match(logged.join("\n"), /update not reported.*hub briefly unavailable/);
  assert.deepEqual(calls, [
    ["delivered", 5, 1, "sent-5"],
    ["delivered", 5, 2, "sent-5"],
    ["failed", 7, 1],
  ]);
});

test("a sent webhook card isn't reported failed when the hub loses the delivery receipt", async () => {
  const seen: unknown[] = [];
  const target = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      seen.push(JSON.parse(text));
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const stop = new AbortController();
  const cards: Card[] = [base, { ...base, id: 6 }];
  const calls: unknown[][] = [];
  const logged: string[] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      calls.push(["delivered", ...args]);
      if (args[0] === 5) throw new Error("hub briefly unavailable");
      return {};
    },
    async failed(...args: unknown[]) {
      calls.push(["failed", args[0], args[1]]);
      return {};
    },
  };
  await webhook({
    hub: hub as any,
    options: {
      url: `http://127.0.0.1:${(target.address() as AddressInfo).port}`,
      body: { msgtype: "text", text: { content: "{text}" } },
    },
    log: (line: string) => logged.push(line),
    signal: stop.signal,
  });
  target.close();
  assert.equal(seen.length, 2, "both cards were posted");
  assert.deepEqual(calls, [
    ["delivered", 5, 1, "sent-5"],
    ["delivered", 6, 1, "sent-6"],
  ]);
  assert.match(logged.join("\n"), /sent, but the delivery receipt wasn't reported.*hub briefly unavailable/);
});

test("feishu: a sent card isn't reported failed when the hub loses the delivery receipt", async () => {
  const lark = join(dir, "lark-cli-receipt");
  writeFileSync(
    lark,
    `#!/bin/sh
case "$*" in
  *"event consume"*) exec sleep 30 ;;
  *) cat > /dev/null; echo '{"ok":true,"data":{"message_id":"om_5"}}' ;;
esac
`,
    { mode: 0o755 },
  );
  const stop = new AbortController();
  const cards: Card[] = [base, { ...base, id: 6 }];
  const calls: unknown[][] = [];
  const logged: string[] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      calls.push(["delivered", ...args]);
      if (args[0] === 5) throw new Error("hub briefly unavailable");
      return {};
    },
    async failed(...args: unknown[]) {
      calls.push(["failed", args[0], args[1]]);
      return {};
    },
  };
  await feishu({
    hub: hub as any,
    options: { user: "ou_me", lark },
    log: (line) => logged.push(line),
    signal: stop.signal,
  });
  assert.deepEqual(calls, [
    ["delivered", 5, 1, "om_5"],
    ["delivered", 6, 1, "om_5"],
  ]);
  assert.match(logged.join("\n"), /card 5 sent, but the delivery receipt wasn't reported.*hub briefly unavailable/);
});

test("GitHub: signed or not taken, and what it says becomes a plain event", () => {
  const secret = "s3cret";
  const body = JSON.stringify({
    action: "opened",
    issue: { number: 12, title: "首页打不开", body: "详情", html_url: "https://github.com/a/b/issues/12" },
    repository: { full_name: "a/b", html_url: "https://github.com/a/b" },
  });
  const headers = (b: string, over: object = {}) => ({
    "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(b).digest("hex")}`,
    "x-github-event": "issues",
    "x-github-delivery": "d-1",
    ...over,
  });
  assert.deepEqual(github({ headers: headers(body), body, secret }), [
    {
      id: "d-1",
      type: "issues.opened",
      subject: "a/b#12",
      summary: "首页打不开",
      detail: "详情",
      link: "https://github.com/a/b/issues/12",
    },
  ]);
  assert.throws(() => github({ headers: headers(body, { "x-hub-signature-256": "sha256=00" }), body, secret }));
  assert.throws(() => github({ headers: { "x-github-event": "issues" }, body, secret }));
  assert.throws(() => github({ headers: headers(body), body, secret: "" }), "no secret set up takes nothing");
  assert.deepEqual(github({ headers: headers("{}", { "x-github-event": "ping" }), body: "{}", secret }), []);
  const odd = JSON.stringify({ repository: { full_name: "a/b c" } });
  assert.match(
    (github({ headers: headers(odd, { "x-github-event": "push" }), body: odd, secret }) as any)[0].subject,
    /^a\/b-c$/,
  );
});

/** A Feishu channel handed these cards, with a lark-cli that refuses every update: what it ran, and what it told the hub. */
async function refusedUpdates(given: Card[]) {
  const log = join(dir, "lark-patch.log");
  const lark = join(dir, "lark-patch");
  rmSync(log, { force: true });
  writeFileSync(
    lark,
    `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *"event consume"*) exec sleep 30 ;;
  *"messages patch"*) cat > /dev/null; exit 1 ;;
  *) cat > /dev/null; echo '{"ok":true,"data":{"message_id":"om_new"}}' ;;
esac
`,
  );
  chmodSync(lark, 0o755);
  const stop = new AbortController();
  const cards: Card[] = [...given];
  const calls: unknown[][] = [];
  const hub = {
    async nextCard() {
      if (cards.length) return { card: cards.shift()! };
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      calls.push(["delivered", ...args]);
      return {};
    },
    async failed(id: number, version: number) {
      calls.push(["failed", id, version]);
      return {};
    },
    async answer(...args: unknown[]) {
      calls.push(["answer", ...args]);
      return { changed: true };
    },
  };
  await feishu({ hub: hub as any, options: { user: "ou_me", lark }, log: () => {}, signal: stop.signal });
  return { lines: readFileSync(log, "utf8").trim().split("\n"), calls };
}

test("feishu: a settled card that can't be updated is sent again, once for each version", async () => {
  // Failure this guards: the bot didn't send the message being updated, so Feishu refuses and the update is dropped once the
  // tries run out. The reader is then stuck looking at the version before the answer.
  const { lines, calls } = await refusedUpdates([{ ...base, version: 2, ref: "om_old", state: "decided", choice: 1 }]);
  assert.ok(
    lines.some((l) => l.includes("messages patch --message-id om_old")),
    "the message that was sent is tried first",
  );
  const sends = lines.filter((l) => l.includes("+messages-send"));
  assert.equal(sends.length, 1, "a refused update falls back to a new message");
  assert.ok(sends[0].includes("--idempotency-key agent-autoloop-card-5-v2 "), "the second message is this version's");
  assert.deepEqual(calls, [["delivered", 5, 2, "om_old"]], "the hub goes on knowing the message it first heard of");
});

test("feishu: an open card that can't be updated isn't sent again, and a first message is keyed by the card alone", async () => {
  // Failure this guards: the hub only counts answers on the first message, so buttons on a second one would do nothing; a
  // first message keyed by its version comes twice when a report is lost and the card has moved on.
  const open = await refusedUpdates([{ ...base, version: 2, ref: "om_old" }]);
  assert.equal(open.lines.filter((l) => l.includes("+messages-send")).length, 0);
  assert.deepEqual(open.calls, [["failed", 5, 2]], "it's tried again later");

  const first = await refusedUpdates([{ ...base, version: 3, ref: null }]);
  const [send] = first.lines.filter((l) => l.includes("+messages-send"));
  assert.ok(send.includes("--idempotency-key agent-autoloop-card-5 "), send);
  assert.deepEqual(first.calls, [["delivered", 5, 3, "om_new"]]);
});
