/**
 * Golden probe for the CLI entry (run with `bun <this file>`, never imported by a test runner).
 *
 * Records, without running any command: every `process.on`/`process.once` registration made while
 * `src/index.ts` evaluates (event names in order), then — in place of `program.parse()` — the whole
 * commander tree: each command's full help text (with `addHelpText` output), its options and what
 * each option parser returns for a few sample values. Prints one JSON document and exits 0.
 */
import { type Command, program } from "commander";

const registrations: string[] = [];
const origOn = process.on.bind(process);
const origOnce = process.once.bind(process);
process.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
  registrations.push(`on:${String(event)}`);
  return origOn(event as never, listener as never);
}) as typeof process.on;
process.once = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
  registrations.push(`once:${String(event)}`);
  return origOnce(event as never, listener as never);
}) as typeof process.once;

const SAMPLES = ["7", "json", "yolo", "bad"];

function probeParser(parse: (value: string, previous: unknown) => unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const sample of SAMPLES) {
    try {
      out[sample] = `=> ${JSON.stringify(parse(sample, undefined))}`;
    } catch (err) {
      out[sample] = `THREW ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return out;
}

function helpOf(cmd: Command): string {
  let text = "";
  cmd.configureOutput({ writeOut: (s) => (text += s), writeErr: (s) => (text += s) });
  cmd.outputHelp();
  return text;
}

/** The root `-d` default is `process.cwd()`: pin it before rendering so help wraps alike on every machine. */
function pinCwdDefaults(cmd: Command, cwd: string): void {
  for (const o of cmd.options) if (o.defaultValue === cwd) o.defaultValue = "<CWD>";
  for (const c of cmd.commands) pinCwdDefaults(c, cwd);
}

function dump(cmd: Command, path: string[]): unknown {
  const fullPath = [...path, cmd.name()];
  return {
    path: fullPath.join(" "),
    help: helpOf(cmd),
    options: cmd.options.map((o) => ({
      flags: o.flags,
      default: o.defaultValue === undefined ? undefined : JSON.stringify(o.defaultValue),
      mandatory: o.mandatory,
      parser: o.parseArg ? probeParser(o.parseArg as (v: string, p: unknown) => unknown) : null,
    })),
    hasAction: typeof (cmd as unknown as { _actionHandler?: unknown })._actionHandler === "function",
    commands: cmd.commands.map((c) => dump(c, fullPath)),
  };
}

let parseCalls = 0;
program.parse = ((): Command => {
  parseCalls++;
  pinCwdDefaults(program, process.cwd());
  const doc = {
    registrations,
    parseCalls,
    tree: dump(program, []),
  };
  process.stdout.write(`${JSON.stringify(doc)}\n`, () => process.exit(0));
  return program;
}) as typeof program.parse;

await import("../../../index.js");
// Only reached if the entry never called parse() (it always should).
process.stdout.write(`${JSON.stringify({ unexpected: "entry finished without parse()" })}\n`);
