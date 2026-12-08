import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function loadModSource(name) {
  const source = await readFile(new URL(`../defaults/mods/fresh/${name}.js`, import.meta.url), "utf8");
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

const { sshProject, sshEndpoint, projectKey, liveEditorTab, freshExecutable, saveFreshExecutable } = await loadModSource("project");
const { checkFresh, startFresh, stopFreshSession, FreshSessionEnded } = await loadModSource("remote");

test("reports a previously launched Fresh session that has ended", async () => {
  const project = { machine: "dev", host: "dev-alias", root: "/project" };
  const exec = async (program, args) => {
    assert.equal(program, "ssh.exe");
    assert.match(args.at(-1), /'preserve' '' ''$/);
    return { code: 44, stdout: "", stderr: "" };
  };
  await assert.rejects(startFresh(exec, sshEndpoint(project.host), project, "fresh"), FreshSessionEnded);
});

test("ends only the inspected Fresh identity in the selected SSH project", async () => {
  const project = { machine: "host-a", host: "dev@host-a:2222", root: "/work/project-a" };
  const identity = JSON.stringify(["1234", "Tue Dec  8 09:00:00 2026"]);
  const exec = (code) => async (program, args) => {
    assert.equal(program, "ssh.exe");
    assert.deepEqual(args.slice(-5, -1), ["-p", "2222", "--", "dev@host-a"]);
    assert.match(args.at(-1), /^cd -- '\/work\/project-a' && /);
    assert.match(args.at(-1), /'stop' '1234' 'Tue Dec  8 09:00:00 2026'$/);
    return { code, stdout: "", stderr: "" };
  };
  await stopFreshSession(exec(0), sshEndpoint(project.host), project, identity);
  await assert.rejects(stopFreshSession(exec(45), sshEndpoint(project.host), project, identity), /session on host-a changed/);
  await assert.rejects(stopFreshSession(exec(1), sshEndpoint(project.host), project, identity), /Could not end the Fresh session on host-a/);
});

test("the public End Fresh session command retains its chosen SSH project", async () => {
  const dir = new URL("../defaults/mods/fresh/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("mod.json", dir), "utf8"));
  const action = manifest.palette.find((item) => item.title === "End Fresh session");
  assert.equal(action.command, "tab.new");
  assert.equal(action.args.mod, "fresh");

  const identity = '["1234","Tue Dec  8 09:00:00 2026"]';
  const a = { id: "A", machine: "host-a", folder: "/work/a", active: true };
  const b = { id: "B", machine: "host-b", folder: "/work/b", active: false };
  const calls = [];
  let replaced = false;
  const names = { "host-a": "alias-a", "host-b": "alias-b" };
  globalThis.freshStopFixture = {
    spaces: () => [b, a],
    props: () => action.args.props,
    hc: async () => ({ code: 0, stdout: JSON.stringify({ machines: Object.entries(names).map(([name, target]) => ({ name, target })) }) }),
    exec: async (command, args) => {
      calls.push({ command, args });
      if (replaced) {
        return args.at(-1).includes("'inspect'")
          ? { code: 0, stdout: '49153\n5678\nTue Dec  8 09:01:00 2026\n', stderr: "" }
          : { code: 45, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: args.at(-1).includes("'inspect'") ? '49152\n1234\nTue Dec  8 09:00:00 2026\n' : "", stderr: "" };
    },
  };
  try {
    const asModule = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
    const sources = {
      "gpui-kit": "export class View {} export const div = null;",
      "gpui-base": "export const InputState = {new: () => ({})}, Input = null, h_flex = null, v_flex = null;",
      "herdr": `const f = globalThis.freshStopFixture;
        export const {spaces, props, hc, exec} = f;
        export const checking = () => false, window = () => ({platform: "windows"});
        export const appHome=null, closeOverlay=null, panes=null, readTextFile=null, run=null, setShared=null, shared=null, theme=null, writeTextFile=null;`,
      "./tunnel.js": "export const forwardFresh = null;",
      "./project.js": await readFile(new URL("project.js", dir), "utf8"),
      "./remote.js": await readFile(new URL("remote.js", dir), "utf8"),
    };
    const main = (await readFile(new URL("main.js", dir), "utf8")).replace(/from "([^"]+)"/g, (_, name) => `from "${asModule(sources[name])}"`);
    const { default: Fresh } = await import(asModule(main));
    let pending;
    const cx = { spawn: (task) => { pending = task(cx); }, notify: () => {} };
    const view = new Fresh();
    view.init(undefined, cx);
    await pending;
    assert.equal(view.session.identity, identity);
    assert.match(calls[0].args.at(-1), /^cd -- '\/work\/a' && /);

    a.active = false;
    b.active = true;
    view.stop(cx);
    assert.equal(calls.length, 1);

    a.active = true;
    b.active = false;
    const retry = new Fresh();
    retry.init(undefined, cx);
    await pending;
    retry.stop(cx);
    await pending;
    assert.equal(calls.length, 3);
    assert.equal(calls[2].args.at(-2), "alias-a");
    assert.match(calls[2].args.at(-1), /^cd -- '\/work\/a' && .*'stop' '1234'/s);
    assert.equal(retry.ended, true);

    const stale = new Fresh();
    stale.init(undefined, cx);
    await pending;
    replaced = true;
    stale.stop(cx);
    await pending;
    assert.equal(stale.ended, false);
    assert.match(stale.error, /session on host-a changed/);
  } finally {
    delete globalThis.freshStopFixture;
  }
});

test("Fresh project identity separates both SSH host and root", () => {
  const a = { host: "dev-alias", root: "/work/project" };
  assert.equal(projectKey({ ...a, machine: "renamed" }), projectKey(a));
  assert.notEqual(projectKey({ ...a, root: "/work/other" }), projectKey(a));
  assert.notEqual(projectKey({ ...a, host: "other-alias" }), projectKey(a));
});

test("reuses the recorded editor by ID regardless of its displayed name", () => {
  const tabs = [{ id: "host/web", name: "Renamed editor" }, { id: "host/terminal", name: "Fresh" }];
  const panes = [{ tab: "host/web", mod: "@herdr/webview" }, { tab: "host/terminal", terminal: "host/t1" }];
  assert.equal(liveEditorTab("host/web", [{ tabs }], panes), "host/web");
  assert.equal(liveEditorTab("host/terminal", [{ tabs }], panes), null);
  assert.equal(liveEditorTab("host/web", [{ tabs: tabs.slice(1) }], panes), null);
});

const machines = [
  { name: "renamed", target: "dev-alias", id: "core-a", via: false },
  { name: "other", target: "other-alias", id: "core-b", via: false },
  { name: "provider", target: "provider-cli connect", id: "core-c", via: true },
];

test("uses the selected SSH space's root and configured SSH target", () => {
  const spaces = [
    { active: false, machine: "other", folder: "/work/project" },
    { active: true, machine: "renamed", folder: "/work/project" },
  ];
  assert.deepEqual(sshProject(spaces, machines), {
    machine: "renamed", host: "dev-alias", root: "/work/project",
  });
  spaces[0].active = true;
  spaces[1].active = false;
  assert.equal(sshProject(spaces, machines).host, "other-alias");
});

test("requires a selected SSH project and a usable SSH destination", () => {
  assert.throws(() => sshProject([{ active: true, machine: null, folder: "/work" }], machines), /SSH project/);
  assert.throws(() => sshProject([{ active: true, machine: "renamed", folder: "" }], machines), /project folder/);
  assert.throws(() => sshProject([{ active: true, machine: "provider", folder: "/work" }], machines), /SSH target/);
});

test("handles bracketed IPv6 and explicit SSH ports consistently", () => {
  const host = "dev@[2001:db8::1]:2222";
  const project = sshProject([{ active: true, machine: "ipv6", folder: "/work" }], [{ name: "ipv6", target: host }]);
  assert.deepEqual(sshEndpoint(project.host), { destination: "dev@2001:db8::1", options: ["-p", "2222"] });
  assert.throws(() => sshEndpoint("dev@[::1]:70000"), /direct SSH target/);
  assert.throws(() => sshEndpoint("-Fother"), /direct SSH target/);
});

test("changing one host's executable keeps another host's path", async () => {
  const original = '{"other-alias":"/opt/other/fresh"}';
  let saved;
  await saveFreshExecutable("fresh.json", "dev-alias", " /opt/web build/fresh ", {
    readTextFile: async () => original,
    writeTextFile: async (file, value, expected) => {
      assert.equal(file, "fresh.json");
      assert.equal(expected, original);
      saved = JSON.parse(value);
    },
  });
  assert.equal(freshExecutable(saved, "dev-alias"), "/opt/web build/fresh");
  assert.equal(freshExecutable(saved, "other-alias"), "/opt/other/fresh");
  assert.equal(freshExecutable(saved, "third-alias"), "fresh");
});

test("distinguishes missing and non-web Fresh on the selected host", async () => {
  const project = { machine: "renamed", root: "/work/project" };
  const result = (code, stdout) => async (command, args, options) => {
    assert.equal(command, "sh");
    assert.equal(args.at(-1), "/opt/web build/fresh");
    assert.deepEqual(options, { cwd: project.root, on: project.machine });
    return { code, stdout, stderr: "" };
  };
  const executable = "/opt/web build/fresh";
  await assert.rejects(checkFresh(result(127, ""), project, executable), /not found on renamed/);
  await assert.rejects(checkFresh(result(0, "      --help"), project, executable), /lacks web support/);
  await checkFresh(result(0, "      --web [<ADDR>]"), project, executable);
});
