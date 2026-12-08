//! Windows WebView2 controllers live on GPUI's STA thread. The shared layout
//! holds only a pane marker. The URL belongs to the local window that opened it.

use super::super::*;
use super::PANE;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::os::windows::ffi::OsStrExt;
use url::{Host, Url};
use webview2_com::{
    AcceleratorKeyPressedEventHandler, CreateCoreWebView2ControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_KEY_EVENT_KIND, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
        COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN, COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC,
        CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2Controller,
        ICoreWebView2EnvironmentOptions,
    },
    NavigationStartingEventHandler, NewWindowRequestedEventHandler, take_pwstr,
};
use windows::Win32::Foundation::{E_POINTER, HWND, RECT};
use windows::core::{Error, HSTRING, PCWSTR, PWSTR};

#[derive(Default)]
pub(in crate::window) struct WebViews {
    state: Rc<RefCell<WindowState>>,
}

#[derive(Default)]
struct WindowState {
    panes: HashMap<String, Rc<WebPane>>,
    frame: Vec<Placement>,
    notifications: Option<RECT>,
    focused: Option<String>,
}

struct Placement {
    pane: String,
    bounds: RECT,
    selected: bool,
}

struct WebPane {
    url: Url,
    state: RefCell<State>,
    placement: std::cell::Cell<Option<RECT>>,
    focused: std::cell::Cell<bool>,
}

#[derive(Default)]
enum State {
    #[default]
    New,
    Loading,
    Ready(ICoreWebView2Controller),
    Failed(String),
}

impl Drop for WebPane {
    fn drop(&mut self) {
        if let State::Ready(controller) = self.state.get_mut() {
            let _ = unsafe { controller.Close() };
        }
    }
}

impl AppWindow {
    pub(in crate::window) fn new_webview_tab(
        &mut self,
        space: Option<String>,
        name: &str,
        value: &Value,
        args: &Value,
        focus: bool,
    ) -> Result<Value, String> {
        if ["mod", "props", "argv", "folder", "task"]
            .iter()
            .any(|key| args.get(key).is_some())
        {
            return Err("tab.new webview accepts only name, space and focus".into());
        }
        let url = value
            .as_str()
            .and_then(loopback_url)
            .ok_or("tab.new webview needs a loopback HTTP or HTTPS URL")?;
        let space = self.mod_tab_space(space)?;
        let opened = self.new_tab_with_mod_pane(space, name, PANE.into(), Value::Null, focus)?;
        let id = opened["pane"]
            .as_str()
            .expect("new mod tab returns a pane id");
        self.webviews.state.borrow_mut().panes.insert(
            id.into(),
            Rc::new(WebPane {
                url,
                state: RefCell::default(),
                placement: Default::default(),
                focused: Default::default(),
            }),
        );
        Ok(opened)
    }

    pub(in crate::window) fn render_webview(
        &self,
        node: &Node,
        focused: &HashSet<String>,
    ) -> AnyElement {
        let id = node.id.clone();
        let manager = self.webviews.state.clone();
        let placement = {
            let manager = manager.borrow();
            let Some(pane) = manager.panes.get(&id) else {
                return placeholder("Open this web tab again from its mod.");
            };
            let message = match &*pane.state.borrow() {
                State::Failed(error) => {
                    return placeholder(format!("WebView2 could not start: {error}"));
                }
                State::Ready(_) => "",
                _ => "Starting WebView2…",
            };
            message
        };
        let focus = focused.contains(&id);
        div()
            .relative()
            .size_full()
            .child(placeholder(placement))
            .child(
                canvas(
                    move |bounds, window, _| {
                        if let Some(bounds) = physical_bounds(bounds, window) {
                            manager.borrow_mut().frame.push(Placement {
                                pane: id,
                                bounds,
                                selected: focus,
                            });
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            )
            .into_any_element()
    }

    pub(in crate::window) fn webview_frame(&self) -> Option<AnyElement> {
        let mut manager = self.webviews.state.borrow_mut();
        manager
            .panes
            .retain(|id, _| self.model.tab_of(id).is_some());
        if manager.panes.is_empty() {
            return None;
        }
        drop(manager);
        let manager = self.webviews.state.clone();
        let covered = self
            .overlays
            .iter()
            .any(|overlay| overlay.kind != OverlayKind::Toast)
            || self.pane_drag.is_some();
        Some(
            canvas(
                move |_, window, _| {
                    let (placements, notifications) = {
                        let mut state = manager.borrow_mut();
                        (std::mem::take(&mut state.frame), state.notifications.take())
                    };
                    let active = window.is_window_active();
                    // Apply outside the render pass. WebView2 can synchronously
                    // send native window messages while updating the child HWND.
                    window.on_next_frame(move |window, cx| {
                        manager.borrow_mut().apply(
                            placements,
                            covered,
                            notifications,
                            active,
                            window,
                            cx,
                        );
                    });
                },
                |_, _, _, _| {},
            )
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .into_any_element(),
        )
    }

    pub(in crate::window) fn webview_notification_frame(&self) -> Option<AnyElement> {
        if self.webviews.state.borrow().panes.is_empty() {
            return None;
        }
        let manager = self.webviews.state.clone();
        Some(
            canvas(
                move |bounds, window, _| {
                    manager.borrow_mut().notifications = physical_bounds(bounds, window)
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0()
            .into_any_element(),
        )
    }
}

fn physical_bounds(bounds: Bounds<Pixels>, window: &Window) -> Option<RECT> {
    let bounds = bounds.intersect(&window.content_mask().bounds);
    if bounds.size.width <= px(0.) || bounds.size.height <= px(0.) {
        return None;
    }
    let scale = window.scale_factor();
    let physical = |value: Pixels| (f32::from(value) * scale).round() as i32;
    Some(RECT {
        left: physical(bounds.left()),
        top: physical(bounds.top()),
        right: physical(bounds.right()),
        bottom: physical(bounds.bottom()),
    })
}

/// GPUI draws notifications behind child HWNDs. Reserve whichever of the two
/// adjoining rectangles leaves more of the page visible and interactive.
fn leave_room_for_notifications(mut pane: RECT, notifications: Option<RECT>) -> Option<RECT> {
    if let Some(area) = notifications
        && pane.left < area.right
        && area.left < pane.right
        && pane.top < area.bottom
        && area.top < pane.bottom
    {
        let left = (area.left - pane.left).max(0);
        let above = (area.top - pane.top).max(0);
        if i64::from(left) * i64::from(pane.bottom - pane.top)
            > i64::from(above) * i64::from(pane.right - pane.left)
        {
            pane.right = pane.left + left;
        } else {
            pane.bottom = pane.top + above;
        }
    }
    (pane.left < pane.right && pane.top < pane.bottom).then_some(pane)
}

fn loopback_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    let loopback = match url.host()? {
        Host::Domain(host) => host == "localhost",
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback(),
    };
    (loopback
        && matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

fn placeholder(message: impl Into<SharedString>) -> AnyElement {
    let message: SharedString = message.into();
    div()
        .size_full()
        .flex()
        .items_center()
        .justify_center()
        .text_color(c("dim"))
        .child(message)
        .into_any_element()
}

impl WindowState {
    fn apply(
        &mut self,
        placements: Vec<Placement>,
        covered: bool,
        notifications: Option<RECT>,
        active: bool,
        window: &mut Window,
        cx: &mut App,
    ) {
        let placements = if covered { Vec::new() } else { placements };
        let next_focus = placements
            .iter()
            .find(|placement| placement.selected)
            .map(|placement| placement.pane.clone());
        let parent = match HasWindowHandle::window_handle(window).map(|handle| handle.as_raw()) {
            Ok(RawWindowHandle::Win32(handle)) => HWND(handle.hwnd.get() as _),
            _ => return,
        };
        if self.focused.is_some() && self.focused != next_focus && active {
            use windows_sys::Win32::UI::{
                Input::KeyboardAndMouse::{GetFocus, SetFocus},
                WindowsAndMessaging::IsChild,
            };
            unsafe {
                let focus = GetFocus();
                if focus.is_null() || IsChild(parent.0, focus) != 0 {
                    SetFocus(parent.0);
                }
            }
        }
        self.focused = next_focus.clone();
        for (id, pane) in &self.panes {
            let position = placements
                .iter()
                .find(|placement| placement.pane == *id)
                .and_then(|placement| {
                    leave_room_for_notifications(placement.bounds, notifications)
                });
            let focus = active && position.is_some() && next_focus.as_ref() == Some(id);
            let old_position = pane.placement.replace(position);
            let old_focus = pane.focused.replace(focus);
            let should_start = position.is_some() && matches!(*pane.state.borrow(), State::New);
            if should_start {
                WebPane::start(pane.clone(), parent, window.to_async(cx));
            } else if let State::Ready(controller) = &*pane.state.borrow() {
                unsafe {
                    if old_position != position {
                        if let Some(bounds) = position {
                            let _ = controller.SetBounds(bounds);
                            let _ = controller.NotifyParentWindowPositionChanged();
                        }
                        let _ = controller.SetIsVisible(position.is_some());
                    }
                    if focus && !old_focus {
                        let _ = controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                    }
                }
            }
        }
    }
}

impl WebPane {
    fn start(pane: Rc<Self>, parent: HWND, context: gpui::AsyncWindowContext) {
        if !matches!(*pane.state.borrow(), State::New) || pane.placement.get().is_none() {
            return;
        }
        *pane.state.borrow_mut() = State::Loading;
        let weak = Rc::downgrade(&pane);
        let on_environment = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new({
            let context = context.clone();
            move |status, environment| {
                let Some(pane) = weak.upgrade() else {
                    return Ok(());
                };
                let result = status
                    .and_then(|()| environment.ok_or_else(|| Error::from(E_POINTER)))
                    .and_then(|environment| {
                        let weak = Rc::downgrade(&pane);
                        let context = context.clone();
                        let on_controller = CreateCoreWebView2ControllerCompletedHandler::create(
                            Box::new(move |status, controller| {
                                if let Some(pane) = weak.upgrade() {
                                    let result = status
                                        .and_then(|()| {
                                            controller.ok_or_else(|| Error::from(E_POINTER))
                                        })
                                        .and_then(|controller| {
                                            pane.configure(controller, context.clone())
                                        });
                                    pane.finish(result, context);
                                } else if let Some(controller) = controller {
                                    let _ = unsafe { controller.Close() };
                                }
                                Ok(())
                            }),
                        );
                        unsafe { environment.CreateCoreWebView2Controller(parent, &on_controller) }
                    });
                if let Err(error) = result {
                    pane.finish(Err(error), context);
                }
                Ok(())
            }
        }));
        let data: Vec<u16> = crate::mods::app_dir()
            .join("webview2")
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let result: windows::core::Result<()> = unsafe {
            CreateCoreWebView2EnvironmentWithOptions(
                PCWSTR::null(),
                PCWSTR(data.as_ptr()),
                None::<&ICoreWebView2EnvironmentOptions>,
                &on_environment,
            )
        };
        if let Err(error) = result {
            pane.finish(Err(error), context);
        }
    }

    fn configure(
        &self,
        controller: ICoreWebView2Controller,
        context: gpui::AsyncWindowContext,
    ) -> windows::core::Result<ICoreWebView2Controller> {
        let result = unsafe {
            (|| {
                controller.SetIsVisible(false)?;
                let webview = controller.CoreWebView2()?;
                let settings = webview.Settings()?;
                settings.SetAreHostObjectsAllowed(false)?;
                settings.SetIsWebMessageEnabled(false)?;
                install_host_shortcuts(&controller, context)?;
                let origin = self.url.origin();
                let mut token = 0;
                webview.add_NavigationStarting(
                    &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            let mut uri = PWSTR::null();
                            args.Uri(&mut uri)?;
                            if !loopback_url(&take_pwstr(uri))
                                .is_some_and(|url| url.origin() == origin)
                            {
                                args.SetCancel(true)?;
                            }
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
                webview.add_NewWindowRequested(
                    &NewWindowRequestedEventHandler::create(Box::new(|_, args| {
                        if let Some(args) = args {
                            args.SetHandled(true)?;
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
                webview.Navigate(&HSTRING::from(self.url.as_str()))?;
                if let Some(bounds) = self.placement.get() {
                    controller.SetBounds(bounds)?;
                    controller.SetIsVisible(true)?;
                    if self.focused.get() {
                        controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)?;
                    }
                }
                Ok(())
            })()
        };
        if result.is_err() {
            let _ = unsafe { controller.Close() };
        }
        result.map(|()| controller)
    }

    fn finish(
        &self,
        result: windows::core::Result<ICoreWebView2Controller>,
        mut context: gpui::AsyncWindowContext,
    ) {
        *self.state.borrow_mut() = match result {
            Ok(controller) => State::Ready(controller),
            Err(error) => State::Failed(error.to_string()),
        };
        let _ = context.update(|window, _| window.refresh());
    }
}

fn install_host_shortcuts(
    controller: &ICoreWebView2Controller,
    mut context: gpui::AsyncWindowContext,
) -> windows::core::Result<()> {
    let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
        let mut key = 0;
        unsafe {
            args.KeyEventKind(&mut kind)?;
            args.VirtualKey(&mut key)?;
        }
        if !matches!(
            kind,
            COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN | COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
        ) {
            return Ok(());
        }
        let Some(stroke) = shortcut_keystroke(key) else {
            return Ok(());
        };
        context
            .update(|window, _| {
                let input = [stroke];
                let binding = window
                    .possible_bindings_for_input(&[])
                    .into_iter()
                    .find(|binding| binding.match_keystrokes(&input) == Some(false));
                if let Some(binding) = binding {
                    // The browser is waiting for the accelerator decision. Run the
                    // GPUI action after the callback returns and releases WebView2.
                    unsafe { args.SetHandled(true)? };
                    let action = binding.action().boxed_clone();
                    window.on_next_frame(move |window, cx| window.dispatch_action(action, cx));
                }
                Ok(())
            })
            .unwrap_or(Ok(()))
    }));
    unsafe { controller.add_AcceleratorKeyPressed(&handler, &mut 0) }
}

fn shortcut_keystroke(key: u32) -> Option<Keystroke> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, MAPVK_VK_TO_CHAR, MapVirtualKeyW, VK_CONTROL, VK_DOWN, VK_END, VK_ESCAPE,
        VK_F1, VK_F24, VK_HOME, VK_LEFT, VK_MENU, VK_NEXT, VK_PRIOR, VK_RIGHT, VK_RMENU, VK_SHIFT,
        VK_TAB, VK_UP,
    };
    let down = |code: u16| unsafe { GetKeyState(i32::from(code)) < 0 };
    let control = down(VK_CONTROL);
    let alt = down(VK_MENU);
    let key = match u16::try_from(key).ok()? {
        key @ VK_F1..=VK_F24 => format!("f{}", key - VK_F1 + 1),
        VK_ESCAPE => "escape".into(),
        VK_TAB => "tab".into(),
        VK_PRIOR => "pageup".into(),
        VK_NEXT => "pagedown".into(),
        VK_HOME => "home".into(),
        VK_END => "end".into(),
        VK_LEFT => "left".into(),
        VK_RIGHT => "right".into(),
        VK_UP => "up".into(),
        VK_DOWN => "down".into(),
        _ => {
            if (!control && !alt) || (control && down(VK_RMENU)) {
                return None;
            }
            let mapped = unsafe { MapVirtualKeyW(key, MAPVK_VK_TO_CHAR) };
            // Ignore dead keys and IME keys. Leave their input with WebView2.
            if mapped == 0 || mapped & 0x8000_0000 != 0 {
                return None;
            }
            char::from_u32(mapped & 0xffff)?
                .to_ascii_lowercase()
                .to_string()
        }
    };
    Some(Keystroke {
        modifiers: Modifiers {
            control,
            alt,
            shift: down(VK_SHIFT),
            ..Default::default()
        },
        key,
        key_char: None,
    })
}

#[cfg(test)]
mod tests {
    use super::{RECT, leave_room_for_notifications};

    #[test]
    fn notification_space_keeps_the_rest_of_the_web_pane_visible() {
        let pane = RECT {
            left: 0,
            top: 0,
            right: 1000,
            bottom: 600,
        };
        let toast = RECT {
            left: 650,
            top: 520,
            right: 990,
            bottom: 590,
        };
        assert_eq!(
            leave_room_for_notifications(pane, Some(toast)),
            Some(RECT {
                bottom: 520,
                ..pane
            })
        );
        let stack = RECT {
            left: 800,
            top: 10,
            right: 990,
            bottom: 590,
        };
        assert_eq!(
            leave_room_for_notifications(pane, Some(stack)),
            Some(RECT { right: 800, ..pane })
        );
        let beside_pane = RECT {
            left: 1010,
            right: 1100,
            ..toast
        };
        assert_eq!(
            leave_room_for_notifications(pane, Some(beside_pane)),
            Some(pane)
        );
    }
}
