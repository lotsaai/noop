// A voluntary exit (self-update, `noop restart`) must not leave a host without a daemon. A service manager restarts only
// a daemon it started itself, so who starts the next one is decided from what the manager reports, on each platform
// (its real output, parsed as `noop status` does). galileo ran a daemon by hand on 2026-12-09: its self-update exit
// left noop.service inactive and the fleet silent for 2h28.
import { expect, test } from "bun:test";
import { comebackPlan, parseLaunchctl, parseSchtasks, parseSystemctl } from "../src/setup";

const systemd = (out: string) => ({ manager: "systemd" as const, ...parseSystemctl(out) });
const launchd = (out: string, installed = true) => ({ manager: "launchd" as const, installed, ...parseLaunchctl(out) });
const schtasks = (out: string) => ({ manager: "schtasks" as const, installed: true, ...parseSchtasks(out) });
const none = { manager: null, installed: false, running: false };

test("systemd restarts only its own main process: a daemon started by hand hands over to the unit", () => {
  const active = systemd("LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=812\nActiveEnterTimestamp=Mon 2026-11-23 09:00:00 UTC\n");
  expect(comebackPlan(active, 812)).toEqual(["service"]);
  // the unit is stopped or runs another daemon: this one (pid 4242) was started in a terminal
  expect(comebackPlan(active, 4242)).toEqual(["start", "spawn"]);
  expect(comebackPlan(systemd("LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nActiveEnterTimestamp=\n"), 4242)).toEqual(["start", "spawn"]);
  // no unit (or systemctl not reachable): only a successor of this code is left
  expect(comebackPlan(systemd("LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\nActiveEnterTimestamp=\n"), 4242)).toEqual(["spawn"]);
  expect(comebackPlan(none, 4242)).toEqual(["spawn"]);
});

test("launchd: the job's pid is this daemon or the caffeinate wrapper it runs under", () => {
  const running = "gui/501/dev.noop.daemon = {\n\tactive count = 1\n\tstate = running\n\tpid = 94085\n\tlast exit code = 0\n}";
  expect(comebackPlan(launchd(running), 94085, 1)).toEqual(["service"]);
  expect(comebackPlan(launchd(running), 94086, 94085)).toEqual(["service"]);
  expect(comebackPlan(launchd(running), 94086, 1)).toEqual(["start", "spawn"]);
  expect(comebackPlan(launchd("gui/501/dev.noop.daemon = {\n\tstate = not running\n\tlast exit code = 0\n}"), 94086, 1)).toEqual(["start", "spawn"]);
  // no LaunchAgent installed: do not install one behind the owner's back
  expect(comebackPlan(launchd("", false), 94086, 1)).toEqual(["spawn"]);
});

test("Task Scheduler reports no pid: its one-minute repeat stays what brings the daemon back", () => {
  expect(comebackPlan(schtasks("TaskName:      \\noop\nStatus:        Running\n"))).toEqual(["service"]);
  expect(comebackPlan(schtasks("TaskName:      \\noop\nStatus:        Ready\n"))).toEqual(["service"]);
});
