// New tasks and continuations share Desktop's official App Server; the bridge persists submission identities.
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { commandLine, powershell, psQuote } from "../../host/command.ts";
import { stablePath } from "../../host/node-path.ts";
import { findProgram, tail, type Adapter } from "../../worker/agents.ts";
import { readMessage } from "../../worker/contract.ts";

export function resultText(text: string) {
  const candidate = text.trimStart().replace(/^主人[，,：:\s]+/, "");
  return candidate !== text && readMessage(candidate).outcome === "failed" ? candidate : text;
}

/** The Codex the desktop app installs, for those without one of their own. */
export function inTheApp() {
  const mac = [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
  ];
  // The Windows installer puts codex.exe in %LOCALAPPDATA%\OpenAI\Codex\bin\<id>; an update adds a new <id> beside the
  // old one and deletes the old one, leaving PATH naming the folder it deleted. So read that folder for the newest
  // codex.exe rather than one path an update rewrites: on 2026-11-20 and 2026-11-21 both morning rules failed with
  // 找不到 codex while the program sat in the folder beside the one PATH named.
  const local = process.env.LOCALAPPDATA;
  const root = local ? path.join(local, "OpenAI", "Codex", "bin") : null;
  if (!root) return mac;
  // An update is emptying these folders while this runs, so each is read on its own and one that has gone is left out:
  // a throw here reaches the round as whichever path vanished rather than as 找不到 codex.
  const folders = (() => {
    try {
      return readdirSync(root, { withFileTypes: true });
    } catch {
      // No Codex desktop install, or a bin this account can't read as a folder.
      return [];
    }
  })();
  const found: { file: string; at: number }[] = [];
  for (const entry of folders) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, "codex.exe");
    try {
      found.push({ file, at: statSync(file).mtimeMs });
    } catch {
      // A folder holding another of the app's programs, or one this update is still emptying.
    }
  }
  return [...found.sort((a, b) => b.at - a.at).map((codex) => codex.file), ...mac];
}

/**
 * When Codex at its usage limit can go on. It says so only in words, in this machine's zone: "try again at Dec 10th,
 * 2026 1:26 AM", just "1:26 AM" when that is today, or "later" when it doesn't know.
 */
function limitedUntil(error: string | undefined) {
  if (!error || !/hit your usage limit/i.test(error)) return {};
  const at = /try again at (.+?)\.?$/.exec(error)?.[1] ?? "";
  const clock = /^(\d{1,2}):(\d{2}) ([AP]M)$/.exec(at);
  let when = Date.parse(at.replace(/(\d)(st|nd|rd|th),/, "$1,"));
  if (clock) {
    const today = new Date();
    today.setHours((Number(clock[1]) % 12) + (clock[3] === "PM" ? 12 : 0), Number(clock[2]), 0, 0);
    when = today.getTime();
  }
  return { limitedUntil: new Date(Number.isNaN(when) ? Date.now() + 60 * 60_000 : when).toISOString() };
}

const adapter: Adapter = {
  command: (turn) => {
    // The elevated Windows sandbox runs as CodexSandboxUsers. Share only the supplied data, never the run token or key.
    if (process.platform === "win32" && turn.contextFile)
      powershell(`
      try { $sid = ([Security.Principal.NTAccount]::new($env:COMPUTERNAME, 'CodexSandboxUsers')).Translate([Security.Principal.SecurityIdentifier]) }
      catch [Security.Principal.IdentityNotMappedException] { exit 0 }
      $file = ${psQuote(turn.contextFile)}
      $acl = [IO.File]::GetAccessControl($file)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'Read', 'Allow'))
      [IO.File]::SetAccessControl($file, $acl)
    `);
    return [
      stablePath(process.execPath),
      "--disable-warning=ExperimentalWarning",
      path.join(import.meta.dirname, "resume.ts"),
      JSON.stringify({
        program: turn.program ?? findProgram("codex", inTheApp),
        turn: {
          ...turn,
          prompt:
            "本轮通过桌面共用的 Codex App Server 运行，不要假定桌面应用的浏览器连接已带到本轮。" +
            "网页操作使用本轮实际可用的浏览器工具，或使用规则或 Skill 中已明确配置的浏览器入口。" +
            "业务处理和中台回执仍由本轮负责；需要本人恢复连接时，按待你处理的约定交回。\n\n" +
            turn.prompt,
        },
      }),
    ];
  },
  cancel: (turn) => adapter.command({ ...turn, resume: turn.resume ?? turn.session, cancel: true }),
  read(stdout, code, stderr) {
    const seen: {
      text?: string;
      session?: string;
      sessionUsage?: object;
      error?: string;
      finished?: boolean;
      started?: boolean;
      completed?: boolean;
      external?: boolean;
    } = {};
    for (const line of stdout.split("\n")) {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      // A login shell's profile prints here too, and `null` is valid JSON.
      if (!event) continue;
      // Like ACP, a resumed conversation may already contain work: a failed connection must preserve it.
      if (event.type === "autoloop.resume") {
        seen.session = event.thread_id;
        seen.started = true;
      } else if (event.type === "autoloop.external") seen.external = event.active;
      else if (event.type === "thread.started") seen.session = event.thread_id;
      else if (event.type === "turn.started") seen.started = true;
      else if (event.type === "item.completed" && event.item?.type === "agent_message") seen.text = event.item.text;
      else if (event.type === "turn.completed") {
        seen.completed = seen.finished = true;
        // A reconnect is announced as an error event and then got over — it fell back to another transport and carried
        // on — so it isn't how the turn ended. A finished run was redone twelve times over one of these.
        delete seen.error;
        if (event.usage) {
          const { input_tokens = 0, output_tokens = 0, cached_input_tokens = 0 } = event.usage;
          seen.sessionUsage = { input: input_tokens, output: output_tokens, cached: cached_input_tokens };
        }
      } else if (event.type === "turn.failed") {
        seen.finished = true;
        seen.error = event.error?.message || "Codex 没跑完这一轮";
      } else if (event.type === "error") seen.error = event.message;
    }
    const { completed, ...reading } = seen;
    // Only a finished turn's last message is its answer; before that it's only as far as it had got.
    if (!completed) delete reading.text;
    if (reading.text) reading.text = resultText(reading.text);
    if (code !== null && !completed && !reading.error) reading.error = tail(stderr) || "Codex 没有完成并留下实际结果";
    if (completed && !reading.text?.trim()) reading.error = "Codex 没有完成并留下实际结果";
    return code !== null && !completed ? { ...reading, ...limitedUntil(reading.error) } : reading;
  },
  link: (session) => `codex://threads/${session}`,
  check(program) {
    try {
      execFileSync(...commandLine([program ?? findProgram("codex", inTheApp), "login", "status"]), {
        encoding: "utf8",
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return null;
    } catch (error) {
      return `Codex 没有登录或用不了：运行 codex login（${(error as Error).message.split("\n")[0]}）`;
    }
  },
};
export default adapter;
