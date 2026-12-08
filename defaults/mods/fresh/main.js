import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, hc, panes, props, readTextFile, run, setShared, shared, spaces, theme, window, writeTextFile } from "herdr";
import { freshExecutable, liveEditorTab, projectKey, saveFreshExecutable, sshEndpoint, sshProject } from "./project.js";
import { checkFresh, FreshSessionEnded, probeFreshSession, startFresh, stopFreshSession } from "./remote.js";
import { forwardFresh } from "./tunnel.js";

const settingsPath = () => `${appHome()}/fresh-executables.json`;

export default class Fresh extends View {
  init(_props, cx) {
    const options = props() ?? {};
    this.project = options.project;
    this.space = options.space;
    this.workerTitle = options.workerTitle;
    this.launchKey = options.launchKey;
    this.error = options.error ?? null;
    this.stopping = options.action === "stop";
    this.ended = options.ended === true;
    this.endedIdentity = options.endedIdentity ?? null;
    this.url = null;
    this.busy = false;
    this.opened = false;
    this.path = InputState.new({ placeholder: "Fresh on the SSH host's PATH" });
    if (checking()) return;
    if (this.stopping) {
      this.prepareStop(cx, spaces().find((entry) => entry.active));
      return;
    }
    if (this.project) {
      if (options.executable !== undefined) this.path.set_value(options.executable);
      else {
        this.busy = true;
        cx.spawn(async (cx) => {
          try {
            const settings = JSON.parse(await readTextFile(settingsPath()) ?? "{}");
            this.path.set_value(settings[this.project.host] ?? "");
          } catch (error) {
            this.error = error.message ?? String(error);
          } finally {
            this.busy = false;
            cx.notify();
          }
        });
      }
      return;
    }

    const space = spaces().find((entry) => entry.id === this.space || (!this.space && entry.active));
    if (options.overlay && window()?.platform === "windows" && space?.machine && space.folder) {
      const key = `fresh.launch:${JSON.stringify([space.machine, space.folder])}`;
      const launch = shared(key);
      const current = spaces().flatMap((entry) => entry.tabs).find((tab) => launch?.id ? tab.id === launch.id : tab.name === launch?.title);
      if (current) run("tab.select", { id: current.id });
      else if (!launch || launch.id || Date.now() >= launch.deadline) {
        const title = `Connecting Fresh ${Date.now()}-${Math.random().toString(36).slice(2)}`;
        setShared(key, { title, deadline: Date.now() + 5000 });
        run("tab.new", { name: title, space: space.id, mod: "fresh", props: { space: space.id, workerTitle: title, launchKey: key } });
      }
      cx.timer.after(200, () => closeOverlay(options.overlay));
      return;
    }
    if (this.workerTitle) {
      const deadline = Date.now() + 5000;
      const attach = (cx) => {
        const owner = spaces().find((entry) => entry.id === this.space);
        this.workerId = owner?.tabs.find((tab) => tab.name === this.workerTitle)?.id;
        if (!this.workerId) {
          if (Date.now() < deadline) cx.timer.after(100, attach);
          return;
        }
        if (this.launchKey && shared(this.launchKey)?.title === this.workerTitle) {
          setShared(this.launchKey, { title: this.workerTitle, id: this.workerId });
        }
        this.resolveProject(cx, owner, this.workerId);
      };
      cx.timer.after(0, attach);
      return;
    }
    this.resolveProject(cx, space, space?.tabs.find((tab) => tab.active)?.id, options.overlay);
  }

  resolveProject(cx, space, origin, overlay) {
    const snapshot = space ? [{ ...space, active: true }] : [];
    cx.spawn(async (cx) => {
      try {
        if (window()?.platform !== "windows") throw new Error("Open Fresh is available on Windows.");
        this.project = await this.readProject(snapshot);
        this.space = space.id;
        const existing = this.existingEditor();
        if (existing && this.hasMonitor(existing)) {
          const activate = this.hasOrigin(origin);
          this.finishWorker();
          if (activate) run("tab.select", { id: existing });
          if (overlay) cx.timer.after(200, () => closeOverlay(overlay));
        } else {
          this.connect(cx, false, overlay, origin);
        }
      } catch (error) {
        this.error = error.message ?? String(error);
        this.releaseWorkerClaim();
        cx.notify();
      }
    });
  }

  async readProject(spaces) {
    const result = await hc(["machine", "ls", "--json"]);
    if (result.code !== 0) throw new Error(result.stderr || "Could not read Herdr's SSH machines.");
    return sshProject(spaces, JSON.parse(result.stdout).machines ?? []);
  }

  prepareStop(cx, space) {
    this.busy = true;
    this.stopSpace = space?.id;
    cx.spawn(async (cx) => {
      try {
        if (window()?.platform !== "windows") throw new Error("Fresh sessions are managed on Windows.");
        this.project = await this.readProject(space ? [space] : []);
        this.session = await probeFreshSession(exec, sshEndpoint(this.project.host), this.project);
      } catch (error) {
        this.error = error.message ?? String(error);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  stop(cx) {
    if (this.busy || !this.session) return;
    const space = spaces().find((entry) => entry.active);
    if (space?.id !== this.stopSpace || space?.machine !== this.project.machine || space?.folder !== this.project.root) {
      this.error = "Select the original SSH project and open End Fresh session again.";
      this.session = null;
      cx.notify();
      return;
    }
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const endpoint = sshEndpoint(this.project.host);
      const { identity } = this.session;
      try {
        await stopFreshSession(exec, endpoint, this.project, identity);
        this.ended = true;
      } catch (error) {
        this.error = error.message ?? String(error);
        try {
          await probeFreshSession(exec, endpoint, this.project);
        } catch (probeError) {
          this.ended = probeError instanceof FreshSessionEnded;
        }
      } finally {
        this.session = null;
        this.busy = false;
        cx.notify();
      }
    });
  }

  connect(cx, save, overlay, origin, allowReplacement = false) {
    if (this.busy) return;
    if (!this.space) {
      const owner = spaces().find((entry) => entry.active && entry.machine === this.project.machine && entry.folder === this.project.root);
      if (!owner) {
        this.error = "Select the original SSH project and run Open Fresh again.";
        cx.notify();
        return;
      }
      this.space = owner.id;
    }
    origin ??= spaces().find((entry) => entry.id === this.space)?.tabs.find((tab) => tab.active)?.id;
    this.busy = true;
    this.error = null;
    this.ended = false;
    cx.notify();
    cx.spawn(async (cx) => {
      let configuredPath = "";
      try {
        const file = settingsPath();
        const { host } = this.project;
        if (save) await saveFreshExecutable(file, host, this.path.value(), { readTextFile, writeTextFile });
        const settings = JSON.parse(await readTextFile(file) ?? "{}");
        configuredPath = settings[host] ?? "";
        if (!save) this.path.set_value(configuredPath);
        const executable = freshExecutable(settings, host);
        await checkFresh(exec, this.project, executable);
        this.session = await startFresh(exec, sshEndpoint(host), this.project, executable, allowReplacement);
        const registered = shared(`${this.editorKey()}:session`);
        const endedEditor = this.existingEditor();
        if (endedEditor && registered && registered !== this.session.identity && !allowReplacement) {
          throw new FreshSessionEnded(this.project.machine, registered);
        }
        const endpoint = shared(`${this.editorKey()}:url`);
        const sameSession = !registered || registered === this.session.identity;
        const expectedUrl = sameSession && endpoint?.tab === endedEditor ? endpoint.url : null;
        this.url = await forwardFresh(exec, appHome(), host, this.session.port, expectedUrl);
        if (allowReplacement && endedEditor && registered && registered === this.endedIdentity && registered !== this.session.identity) {
          run("tab.close", { id: endedEditor });
          setShared(this.editorKey(), null);
        }
        this.openEditor(cx, this.hasOrigin(origin));
        this.opened = true;
      } catch (error) {
        this.error = error.message ?? String(error);
        this.ended = error instanceof FreshSessionEnded;
        if (this.ended) this.endedIdentity = error.identity;
        if (overlay) {
          run("tab.new", {
            name: "Fresh connection", space: this.space, mod: "fresh", focus: this.hasOrigin(origin),
            props: { project: this.project, space: this.space, error: this.error, ended: this.ended, endedIdentity: this.endedIdentity, executable: configuredPath },
          });
        }
      } finally {
        this.busy = false;
        cx.notify();
        if (overlay) cx.timer.after(200, () => closeOverlay(overlay));
      }
    });
  }

  hasOrigin(origin) {
    const space = spaces().find((entry) => entry.id === this.space);
    return Boolean(origin && space?.active && space.tabs.some((tab) => tab.id === origin && tab.active));
  }

  finishWorker() {
    if (!this.workerTitle) return;
    const space = spaces().find((entry) => entry.id === this.space);
    const worker = space?.tabs.find((tab) => this.workerId ? tab.id === this.workerId : tab.name === this.workerTitle);
    this.releaseWorkerClaim();
    if (worker) run("tab.close", { id: worker.id });
  }

  releaseWorkerClaim() {
    if (this.launchKey && shared(this.launchKey)?.title === this.workerTitle) setShared(this.launchKey, null);
  }

  openEditor(cx, focus = true) {
    const key = this.editorKey();
    const existing = this.existingEditor();
    if (existing) {
      if (this.hasMonitor(existing)) this.finishWorker();
      else this.monitorEditor(cx, existing);
      if (focus) run("tab.select", { id: existing });
      return;
    }
    const pending = shared(key);
    if (pending?.deadline > Date.now()) {
      cx.timer.after(150, (cx) => this.openEditor(cx, focus && this.hasOrigin(this.workerId)));
      return;
    }
    const pendingTitle = `Opening Fresh ${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const deadline = Date.now() + 5000;
    setShared(key, { deadline, title: pendingTitle });
    run("tab.new", { name: pendingTitle, space: this.space, webview: this.url, focus });
    const register = (cx) => {
      const entry = spaces().find((space) => space.id === this.space);
      const created = entry?.tabs.find((tab) => tab.name === pendingTitle);
      if (!created) {
        if (Date.now() < deadline) cx.timer.after(100, register);
        else if (shared(key)?.title === pendingTitle) setShared(key, null);
        return;
      }
      setShared(key, created.id);
      run("tab.rename", { id: created.id, name: "Fresh" });
      this.monitorEditor(cx, created.id);
      if (focus && entry.active && entry.tabs.some((tab) => tab.id === created.id && tab.active)) run("tab.select", { id: created.id });
    };
    cx.timer.after(100, register);
  }

  editorKey() { return `fresh.editor:${projectKey(this.project)}`; }

  existingEditor() { return liveEditorTab(shared(this.editorKey()), spaces(), panes()); }

  hasMonitor(tab) {
    const monitor = shared(`${this.editorKey()}:monitor`);
    return monitor?.tab === tab && monitor.owner !== this.workerId && monitor.expires > Date.now();
  }

  monitorEditor(cx, tab) {
    if (!this.workerId) return;
    const key = `${this.editorKey()}:monitor`;
    const owner = this.workerId;
    const { host } = this.project;
    setShared(`${this.editorKey()}:session`, this.session.identity);
    setShared(`${this.editorKey()}:url`, { tab, url: this.url });
    const heartbeat = () => setShared(key, { owner, tab, expires: Date.now() + 90000 });
    heartbeat();
    this.releaseWorkerClaim();
    run("tab.settle", { id: owner });
    let title = "Fresh";
    let base = title;
    const show = (suffix = "") => {
      const actual = spaces().flatMap((space) => space.tabs).find((entry) => entry.id === tab)?.name;
      if (!actual) return;
      if (actual !== title) base = actual;
      const next = base + suffix;
      if (actual !== next) run("tab.rename", { id: tab, name: next });
      title = next;
    };
    const tick = (cx) => cx.spawn(async (cx) => {
      if (shared(key)?.owner !== owner || this.existingEditor() !== tab) {
        if (shared(key)?.owner === owner) setShared(key, null);
        run("tab.close", { id: owner });
        return;
      }
      heartbeat();
      try {
        const active = await probeFreshSession(exec, sshEndpoint(host), this.project);
        if (active.identity !== this.session.identity || active.port !== this.session.port) {
          throw new FreshSessionEnded(this.project.machine, this.session.identity);
        }
        this.url = await forwardFresh(exec, appHome(), host, active.port, this.url);
        show();
      } catch (error) {
        if (error instanceof FreshSessionEnded) {
          show(" — session ended");
          setShared(key, null);
          run("tab.close", { id: owner });
          return;
        }
        show(" — disconnected");
      }
      cx.timer.after(5000, tick);
    });
    cx.timer.after(5000, tick);
  }

  render() {
    const colors = theme();
    const view = v_flex().size_full().p(16).gap(10).text_color(colors.foreground);
    if (this.project) {
      view.child(div().font_semibold().child(`Fresh on ${this.project.machine}`))
        .child(div().text_color(colors.dim).child(this.project.root));
    }
    if (this.stopping) {
      if (this.busy) return view.child("Checking Fresh session…");
      if (this.ended) return view.child("Fresh session ended.");
      if (this.error) return view.child(div().child(this.error));
      if (this.session) {
        view.child("Ending this session discards its unsaved edits.")
          .child(div().id("fresh-stop").cursor_pointer()
            .on_click((_event, cx) => this.stop(cx)).child("End this Fresh session"));
      }
      return view;
    }
    if (this.busy) return view.child("Connecting to Fresh…");
    if (this.error) view.child(div().child(this.error));
    if (!this.project) return this.error ? view : view.child(this.opened ? "Fresh connection opened." : "Opening Fresh…");

    if (this.ended) {
      return view.child(div().id("fresh-restart").cursor_pointer()
        .on_click((_event, cx) => this.connect(cx, false, undefined, undefined, true)).child("Start a new Fresh session"));
    }

    if (this.url) {
      view.child(div().child(this.url))
        .child(div().id("fresh-open-editor").cursor_pointer().on_click((_event, cx) => this.openEditor(cx)).child("Open editor"))
        .child(div().id("fresh-copy-url").cursor_pointer().on_click((_event, cx) => {
          cx.write_to_clipboard(this.url);
        }).child("Copy Fresh address"));
    } else {
      view.child(div().child("Fresh executable for this host"))
        .child(h_flex().gap(8).items_center().child(Input.new(this.path).flex_1().h(32).px(8)
          .border(1).border_color(colors.input).bg(colors.background).text_color(colors.foreground))
          .child(div().id("fresh-retry").px(10).py(6).rounded(5).bg(colors.solid)
            .text_color(colors.solid_foreground).cursor_pointer()
            .on_click((_event, cx) => this.connect(cx, true)).child("Save path and retry")));
    }
    return view;
  }
}
