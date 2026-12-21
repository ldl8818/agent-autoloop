// Feishu (Lark), through the official lark-cli: it holds the app's credentials and the long connection that brings
// clicks back, so this machine needs no public address. Only one listener can hold an app's card clicks, so run this in
// one place.
//   "channels": { "feishu": { "key": "…", "user": "ou_xxx" } } in config.json
//   "channels": { "feishu": { "name": "飞书", "answerers": ["ou_xxx"] } } in rules.json: who may answer.
import { execFile, spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import type { Card, ChannelContext } from "../../host/channels.ts";
import { eachLine } from "../../host/lines.ts";
import { commandLine } from "../../host/command.ts";
import { fit } from "../../worker/contract.ts";

/** Feishu sends these values as JSON in a string, which may be empty. */
function safeJson(text: unknown): any {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function outcomeOf(card: Card) {
  const chosen = card.choice === null ? card.answer : card.options[card.choice];
  if (card.state === "decided") return `你选了「${chosen}」，已记录，等待处理。`;
  if (card.state === "done") return `你选了「${chosen}」。${card.result ? `已执行：${card.result}` : "已执行。"}`;
  if (card.state === "closed" && card.kind === "ask") return `不用决定了：${card.result ?? ""}`;
  return card.state === "closed" && card.result ? card.result : null;
}

/** Labels are display-only; the rule and card number still determine where an answer goes. */
function projectName(card: Card, projects: Record<string, string>) {
  // /tell without a rule uses the configured source/task name as its title.
  const origin = card.rule ?? card.title;
  const match = Object.entries(projects)
    .filter(([prefix, name]) => prefix && typeof name === "string" && name.trim() && origin.startsWith(prefix))
    .sort(([a], [b]) => b.length - a.length)[0];
  return match?.[1].trim() || card.project || "中台";
}

function taskTitleOf(card: Card) {
  if (card.kind === "notice" && card.title === card.rule) {
    if (card.taskTitle?.trim()) return card.taskTitle.trim();
  }
  return card.title;
}

function headingOf(card: Card, projects: Record<string, string>) {
  const title = Array.from(
    taskTitleOf(card)
      .replace(/^主人[，,：:]\s*/u, "")
      .split("\n")[0],
  )
    .slice(0, 36)
    .join("");
  const status =
    card.state === "open"
      ? card.kind === "ask"
        ? "等待决定"
        : "待处理"
      : card.state === "decided"
        ? "等待处理"
        : card.state === "done"
          ? "已执行"
          : card.kind === "ask"
            ? "已结束"
            : card.result
              ? "已结案"
              : "进度通知";
  return { title, heading: `${projectName(card, projects)}｜${title}｜${status}` };
}

function contentOf(card: Card, settled: boolean, title: string) {
  if (!card.text && title === card.title) return [];
  const marker = "\n\n## 详情\n";
  const at = card.text.indexOf(marker);
  const lead = at < 0 ? card.text : card.text.slice(0, at);
  const long = lead.length > 200;
  const preview = long ? Array.from(lead.split("\n")[0]).slice(0, 180).join("") : lead;
  const original = settled || long ? card.text : at < 0 ? "" : card.text.slice(at + marker.length);
  const details = (title !== card.title && taskTitleOf(card) === card.title ? `${card.title}\n\n` : "") + original;
  return [
    ...(!settled && preview
      ? [long ? { tag: "div", text: { tag: "plain_text", content: preview } } : { tag: "markdown", content: preview }]
      : []),
    ...(details
      ? [
          {
            tag: "collapsible_panel",
            expanded: false,
            header: { title: { tag: "plain_text", content: settled ? "查看原始内容" : "查看详情" } },
            elements: [{ tag: "markdown", content: details }],
          },
        ]
      : []),
  ];
}

function standardForm(card: Card) {
  const notice = card.kind === "notice";
  // Both forms submit `note`; an ask uses it as the answer, a notice records it when closing the card.
  return {
    tag: "form",
    name: notice ? "handling_note" : `ask_text_${card.id}`,
    elements: [
      {
        tag: "input",
        name: "note",
        input_type: "multiline_text",
        rows: 2,
        auto_resize: true,
        max_length: 1000,
        // The label stays while typing, the placeholder goes: an option click doesn't carry the words, so the label says so.
        label: {
          tag: "plain_text",
          content: notice ? "处理说明（可不填）" : "写了字要点“提交文字”，点选项不会带上写的字",
        },
        label_position: "top",
        placeholder: {
          tag: "plain_text",
          content: notice ? "比如：已回复他视频下周发；或：群发广告，不用管" : "选项都不合适，就直接写回答",
        },
      },
      {
        tag: "button",
        name: notice ? `handling_note_submit_${card.id}` : `ask_text_submit_${card.id}`,
        form_action_type: "submit",
        type: notice ? "primary" : "default",
        text: { tag: "plain_text", content: notice ? "记录并结案" : "提交文字" },
      },
    ],
  };
}

function customAskForm(card: Card) {
  return {
    tag: "form",
    name: `custom_answer_${card.id}`,
    // Forms cannot be nested inside panels; put the panel inside a root-level form.
    elements: [
      {
        tag: "collapsible_panel",
        expanded: false,
        header: { title: { tag: "plain_text", content: "其他方案：我来说明" } },
        elements: [
          {
            tag: "input",
            input_type: "multiline_text",
            auto_resize: true,
            max_length: 1000,
            name: "answer",
            rows: 3,
            required: true,
            placeholder: { tag: "plain_text", content: "写下您的方案，也可用输入法语音转文字，检查后提交" },
          },
          {
            tag: "button",
            form_action_type: "submit",
            type: "primary",
            name: `custom_answer_submit_${card.id}`,
            text: { tag: "plain_text", content: "按我的说明继续" },
          },
        ],
      },
    ],
  };
}

type PresentationCard = Card & {
  sourceLabel?: string;
  choiceOffset?: number;
  hideTextAnswer?: boolean;
};

/** What lark-cli said, on one line and short enough for a log, without cutting a character in half. */
const oneLine = (text: unknown) =>
  fit(
    String(text ?? "")
      .replace(/\s+/g, " ")
      .trim(),
    300,
  );

/**
 * A failure as the reason and the next thing to do: the CLI's error body is JSON meant for a program, not the reader.
 * The bot's permissions come from the app's settings in Feishu's developer console, and signing in again doesn't change
 * them; only the user identity is fixed by lark-cli auth login.
 */
function explain(where: string, body: any, failure: Error | undefined, printed: string, identity?: string) {
  const type = typeof body?.type === "string" ? body.type : "";
  const said = typeof body?.message === "string" ? oneLine(body.message) : "";
  const because = [type, said].filter(Boolean).join("：");
  if (type === "authorization" || type === "authentication") {
    const page = typeof body?.console_url === "string" ? `：${oneLine(body.console_url)}` : "";
    const hint = typeof body?.hint === "string" ? oneLine(body.hint) : "";
    return identity === "bot"
      ? `${where} 没通过飞书授权（${because}）：在飞书开发者后台给这个应用开通所需权限${page}`
      : `${where} 没通过飞书授权（${because}）：${hint || "在这台电脑运行 lark-cli auth login 重新登录"}`;
  }
  if (because) return `${where} 失败：飞书说 ${because}`;
  return `${where} 失败：${(oneLine(printed) || oneLine(failure?.message)).replace(/^Error:\s*/, "") || "没有说明原因"}`;
}

/** One card, as it looks now: the options while it's open, what became of it after. */
export function render(
  card: PresentationCard,
  projects: Record<string, string> = {},
  cardStyle: "custom" | "upstream" = "upstream",
) {
  const { title, heading } = headingOf(card, projects);
  const outcome = outcomeOf(card);
  const open = card.state === "open";
  const notice = card.kind === "notice";
  const custom = cardStyle === "custom";
  // Each option is a block across the card, its words wrapping: buttons in a row, one line high, cut long options off.
  const option = (label: string, index: number) => ({
    tag: "interactive_container",
    width: "fill",
    has_border: true,
    border_color: index === card.recommend ? "blue" : "grey",
    corner_radius: "8px",
    padding: "8px 12px 8px 12px",
    behaviors: [{ type: "callback", value: { card: card.id, choice: (card.choiceOffset ?? 0) + index } }],
    elements: [{ tag: "div", text: { tag: "plain_text", content: label } }],
  });
  const afterwards = [
    ...(outcome ? [{ tag: "markdown", content: `**${outcome}**` }] : []),
    ...(notice && card.answer
      ? [{ tag: "div", text: { tag: "plain_text", content: `处理说明：${card.answer}` } }]
      : []),
  ];
  const textForm = open && !card.hideTextAnswer ? [custom && !notice ? customAskForm(card) : standardForm(card)] : [];
  const controls = [
    ...(notice ? textForm : []),
    ...(open ? card.options.map(option) : []),
    ...(notice ? [] : textForm),
  ];
  const body = custom
    ? [...afterwards, ...contentOf(card, !!outcome, title), ...controls]
    : [...(card.text ? [{ tag: "markdown", content: card.text }] : []), ...(open ? controls : afterwards)];
  return {
    schema: "2.0",
    config: { update_multi: true, enable_forward: false },
    header: {
      title: { tag: "plain_text", content: heading },
      ...(card.rule && card.rule !== card.title
        ? { subtitle: { tag: "plain_text", content: `来源：${card.sourceLabel ?? card.rule}` } }
        : {}),
      template: open ? "blue" : card.state === "closed" ? "grey" : "green",
    },
    body: {
      elements: [...body, { tag: "div", text: { tag: "plain_text", content: `卡片 #${card.id}` } }],
    },
  };
}

type Render = (card: PresentationCard) => ReturnType<typeof render>;
type Present = (card: Card, display: Render) => ReturnType<Render> | Promise<ReturnType<Render>>;

export default function feishu(context: ChannelContext) {
  return withPresentation(context, (card, display) => display(card));
}

/** Optional local display policy; delivery and callback handling stay in this channel. */
export async function withPresentation({ hub, options, log, signal }: ChannelContext, present: Present) {
  const program = (options.lark as string | undefined) ?? "lark-cli";
  const lark = async (args: string[], input?: string) => {
    const ran = await new Promise<{ failure?: Error; stdout: string; stderr: string }>((resolve) => {
      const child = execFile(
        ...commandLine([program, ...args]),
        { encoding: "utf8", timeout: 60_000, signal, windowsHide: true },
        (failure, stdout, stderr) => resolve({ failure: failure ?? undefined, stdout, stderr }),
      );
      child.stdin!.on(
        "error",
        input === undefined ? () => {} : (failure) => resolve({ failure, stdout: "", stderr: "" }),
      );
      child.stdin!.end(input);
    });
    const where = `lark-cli ${args.slice(0, 3).join(" ")}`;
    // What it did is on stdout; what went wrong is on stderr, and an error body can come with either exit code.
    const printed = ran.failure ? ran.stderr : ran.stdout;
    let out: any;
    try {
      out = JSON.parse(printed);
    } catch {
      out = null;
    }
    const identity =
      typeof out?.identity === "string" ? out.identity : args.includes("--as") ? args[args.indexOf("--as") + 1] : "";
    if (out?.ok === false || out?.error)
      throw new Error(explain(where, out.error ?? out, ran.failure, printed, identity));
    if (ran.failure) throw new Error(explain(where, null, ran.failure, printed));
    if (!out) throw new Error(`${where} 失败：返回的不是 JSON（${oneLine(printed) || "没有输出"}）`);
    return out;
  };
  const owner = (options.user as string | undefined) ?? (await lark(["auth", "status"], "")).identities?.user?.openId;
  if (!owner) throw new Error("飞书通道要在 config.json 写 user，或者先 lark-cli auth login");

  const updateMessage = (ref: string, content: string) =>
    lark(["im", "messages", "patch", "--message-id", ref, "--as", "bot", "--data", "-"], JSON.stringify({ content }));

  /** Sends the card's words as a new message, or hands back the one an earlier try with this key already made. */
  async function sendMessage(key: string, content: string) {
    const target = ["--user-id", owner, "--as", "bot", "--msg-type", "interactive"];
    const once = ["--idempotency-key", key];
    return (await lark(["im", "+messages-send", ...target, ...once, "--content", content])).data.message_id as string;
  }

  async function deliver() {
    while (!signal.aborted) {
      let card: Card | null;
      try {
        ({ card } = await hub.nextCard(50));
      } catch (error) {
        log(`couldn't reach the hub: ${error}`);
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        continue;
      }
      if (!card) continue;
      try {
        const projects = options.projects;
        const content = JSON.stringify(
          await present(card, (shown) =>
            render(
              shown,
              projects && typeof projects === "object" && !Array.isArray(projects)
                ? (projects as Record<string, string>)
                : {},
              options.cardStyle === "custom" ? "custom" : "upstream",
            ),
          ),
        );
        let ref = card.ref;
        if (ref) {
          try {
            await updateMessage(ref, content);
          } catch (error) {
            // The bot may not be the sender of the message it is told to change, and Feishu refuses that outright. An open
            // card stays as it is: the hub only counts answers on the message it first heard of, whose buttons still work.
            if (card.state === "open") throw error;
            // A settled one has no buttons: a second card is worse than one, a card frozen at the version before the answer
            // is worse than both. The key has the version so that a retry of this one makes no third.
            log(`card ${card.id}: couldn't update ${ref} (${error}); sending it again`);
            await sendMessage(`agent-autoloop-card-${card.id}-v${card.version}`, content);
          }
          // The key is the card alone, not its version: a report that got lost must not make a second message.
        } else ref = await sendMessage(`agent-autoloop-card-${card.id}`, content);
        await hub.delivered(card.id, card.version, ref);
      } catch (error) {
        log(`card ${card.id} not sent: ${error}`);
        await hub.failed(card.id, card.version, String(error)).catch(() => {});
      }
    }
  }

  /** Only the owner's click on the card that was sent counts; the hub checks both. */
  async function clicked(line: string) {
    const event = JSON.parse(line);
    const form = safeJson(event.form_value);
    const value = safeJson(event.action_value);
    // A form's submit button can't carry a value, so its name holds the card's number.
    const action = String(event.action_name ?? "");
    const textButton = /^(custom_answer|ask_text)_submit_(\d+)$/.exec(action);
    const noteButton = /^handling_note_submit_(\d+)$/.exec(action);
    const cardId = textButton
      ? Number(textButton[2])
      : Number.isInteger(value?.card)
        ? value.card
        : Number(noteButton?.[1]);
    if (!Number.isInteger(cardId)) return;
    const given: { choice?: number; by?: string; ref?: string; text?: string } = {
      by: event.operator_id,
      ref: event.message_id,
    };
    if (textButton) {
      const text = textButton[1] === "custom_answer" ? form?.answer : form?.note;
      if (typeof text !== "string" || !text.trim() || text.length > 1000) return;
      given.text = text;
    } else {
      // A notice's only option is that it's been handled, so submitting its form picks it.
      const choice = Number.isInteger(value?.choice) ? value.choice : form ? 0 : null;
      if (choice === null) return;
      given.choice = choice;
      if (typeof form?.note === "string") given.text = form.note;
    }
    const answer = await hub.answer(cardId, given);
    const how = textButton ? "text submitted" : form ? "note submitted" : "answered";
    log(`card ${cardId}: ${how} by ${event.operator_id}, ${answer.changed ? "counted" : "already settled"}`);
  }

  async function listen() {
    // Feishu can go on counting a connection that's gone (often the one from before a restart) for hours, and lark-cli
    // refuses every listener until it lets go; `event status` and `event stop` only reach this computer's bus.
    let refused = false;
    while (!signal.aborted) {
      // stdin stays open: lark-cli ends an unbounded consume when its stdin closes.
      const consume = spawn(...commandLine([program, "event", "consume", "card.action.trigger", "--as", "bot"]), {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      // Unheard, this would end the whole hub. A process that never started still closes, which starts it again below.
      consume.on("error", (error) => log(`the click listener couldn't run: ${error}`));
      const stop = () => consume.kill();
      signal.addEventListener("abort", stop);
      let conflict = false;
      eachLine(consume.stderr, (line) => {
        if (/another event bus is already connected/.test(line)) conflict = true;
        log(line);
      });
      eachLine(consume.stdout, (line) => void clicked(line).catch((error) => log(`click not handled: ${error}`)));
      await new Promise((resolve) => consume.on("close", resolve));
      signal.removeEventListener("abort", stop);
      if (signal.aborted) break;
      if (conflict && !refused) {
        log(
          "飞书那边还记着这个应用的另一条事件连接，拒绝再连：在它放开之前卡片点击收不到。" +
            "常见于刚重启，旧连接可能要几个小时才放开；别的电脑也在跑这个应用的监听就先停掉它。1 分钟后再试，连上前不再重复这条。",
        );
      }
      refused = conflict;
      if (!conflict) log("the click listener stopped; starting it again in 10 seconds");
      await wait(conflict ? 60_000 : 10_000, undefined, { signal }).catch(() => {});
    }
  }

  await Promise.all([deliver(), listen()]);
}
