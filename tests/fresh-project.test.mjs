import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function loadModSource(name) {
  const source = await readFile(new URL(`../defaults/mods/fresh/${name}.js`, import.meta.url), "utf8");
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

const { sshProject, sshEndpoint, projectKey, liveEditorTab, freshExecutable, saveFreshExecutable } = await loadModSource("project");
const { checkFresh, startFresh, FreshSessionEnded } = await loadModSource("remote");

test("reports a previously launched Fresh session that has ended", async () => {
  const project = { machine: "dev", host: "dev-alias", root: "/project" };
  const exec = async (program, args) => {
    assert.equal(program, "ssh.exe");
    assert.match(args.at(-1), /'preserve'$/);
    return { code: 44, stdout: "", stderr: "" };
  };
  await assert.rejects(startFresh(exec, sshEndpoint(project.host), project, "fresh"), FreshSessionEnded);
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
