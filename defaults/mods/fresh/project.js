export function sshEndpoint(host) {
  const endpoint = /^((?:[a-z0-9_.-]+@)?(?:[a-z0-9_.-]+|\[[a-f0-9:]+\]))(?::(\d+))?$/i.exec(host);
  if (!endpoint || endpoint[1].startsWith("-") || (endpoint[2] && (+endpoint[2] < 1 || +endpoint[2] > 65535))) {
    throw new Error("Fresh needs a direct SSH target or an OpenSSH config alias.");
  }
  return {
    destination: endpoint[1].replace(/\[([a-f0-9:]+)\]/i, "$1"),
    options: endpoint[2] ? ["-p", String(Number(endpoint[2]))] : [],
  };
}

// The selected space determines the project even when its terminal changes directories.
export function sshProject(spaces, machines) {
  const space = spaces.find((entry) => entry.active);
  if (!space?.machine) throw new Error("Select an SSH project before opening Fresh.");
  if (!space.folder) throw new Error("Set a project folder for this space before opening Fresh.");

  const machine = machines.find((entry) => entry.name === space.machine);
  const host = machine?.target;
  if (machine?.via || !host) {
    throw new Error(`Herdr machine ${space.machine} needs a direct SSH target to open Fresh.`);
  }
  sshEndpoint(host);
  return { machine: space.machine, host, root: space.folder };
}

export function projectKey({ host, root }) {
  return JSON.stringify([host, root]);
}

export function liveEditorTab(tabId, spaces, panes) {
  if (!tabId || !panes.some((pane) => pane.tab === tabId && pane.mod === "@herdr/webview")) return null;
  return spaces.some((space) => space.tabs.some((tab) => tab.id === tabId)) ? tabId : null;
}

export function freshExecutable(settings, host) {
  return Object.hasOwn(settings, host) ? settings[host] : "fresh";
}

export async function saveFreshExecutable(file, host, executable, { readTextFile, writeTextFile }) {
  const before = await readTextFile(file);
  const settings = Object.assign(Object.create(null), before === null ? {} : JSON.parse(before));
  const value = executable.trim();
  if (value) settings[host] = value;
  else delete settings[host];
  await writeTextFile(file, `${JSON.stringify(settings, null, 2)}\n`, before);
}
