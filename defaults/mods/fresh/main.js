import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, hc, props, readTextFile, run, spaces, theme, window, writeTextFile } from "herdr";
import { freshExecutable, saveFreshExecutable, sshEndpoint, sshProject } from "./project.js";
import { checkFresh, startFresh } from "./remote.js";
import { forwardFresh } from "./tunnel.js";

const settingsPath = () => `${appHome()}/fresh-executables.json`;

export default class Fresh extends View {
  init(_props, cx) {
    const options = props() ?? {};
    this.project = options.project;
    this.space = options.space;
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

    const space = spaces().find((entry) => entry.active);
    const snapshot = space ? [space] : [];
    cx.spawn(async (cx) => {
      try {
        if (window()?.platform !== "windows") throw new Error("Open Fresh is available on Windows.");
        const result = await hc(["machine", "ls", "--json"]);
        if (result.code !== 0) throw new Error(result.stderr || "Could not read Herdr's SSH machines.");
        this.project = sshProject(snapshot, JSON.parse(result.stdout).machines ?? []);
        this.space = space.id;
        this.connect(cx, false, options.overlay, space.tabs.find((tab) => tab.active)?.id);
      } catch (error) {
        this.error = error.message ?? String(error);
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
        this.openEditor(this.hasOrigin(origin));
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

  openEditor(focus = true) {
    run("tab.new", { name: "Fresh", space: this.space, webview: this.url, focus });
  }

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
        .child(div().id("fresh-open-editor").cursor_pointer().on_click(() => this.openEditor()).child("Open editor"))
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
