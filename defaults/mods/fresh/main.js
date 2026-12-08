import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, hc, panes, props, readTextFile, run, setShared, shared, spaces, theme, window, writeTextFile } from "herdr";
import { freshExecutable, liveEditorTab, projectKey, saveFreshExecutable, sshEndpoint, sshProject } from "./project.js";
import { checkFresh, startFresh } from "./remote.js";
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
    this.url = null;
    this.busy = false;
    this.opened = false;
    this.path = InputState.new({ placeholder: "Fresh on the SSH host's PATH" });
    if (checking()) return;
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
        const result = await hc(["machine", "ls", "--json"]);
        if (result.code !== 0) throw new Error(result.stderr || "Could not read Herdr's SSH machines.");
        this.project = sshProject(snapshot, JSON.parse(result.stdout).machines ?? []);
        this.space = space.id;
        const existing = this.existingEditor();
        if (existing) {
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

  connect(cx, save, overlay, origin) {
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
        const port = await startFresh(exec, sshEndpoint(host), this.project, executable);
        this.url = await forwardFresh(exec, appHome(), host, port);
        this.openEditor(cx, this.hasOrigin(origin));
        this.opened = true;
      } catch (error) {
        this.error = error.message ?? String(error);
        if (overlay) {
          run("tab.new", {
            name: "Fresh connection", space: this.space, mod: "fresh", focus: this.hasOrigin(origin),
            props: { project: this.project, space: this.space, error: this.error, executable: configuredPath },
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
      this.finishWorker();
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
      this.finishWorker();
      if (focus && entry.active && entry.tabs.some((tab) => tab.id === created.id && tab.active)) run("tab.select", { id: created.id });
    };
    cx.timer.after(100, register);
  }

  editorKey() { return `fresh.editor:${projectKey(this.project)}`; }

  existingEditor() { return liveEditorTab(shared(this.editorKey()), spaces(), panes()); }

  render() {
    const colors = theme();
    const view = v_flex().size_full().p(16).gap(10).text_color(colors.foreground);
    if (this.project) {
      view.child(div().font_semibold().child(`Fresh on ${this.project.machine}`))
        .child(div().text_color(colors.dim).child(this.project.root));
    }
    if (this.busy) return view.child("Connecting to Fresh…");
    if (this.error) view.child(div().child(this.error));
    if (!this.project) return this.error ? view : view.child(this.opened ? "Fresh connection opened." : "Opening Fresh…");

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
