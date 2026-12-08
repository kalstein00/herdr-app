//! WebView panes keep their tab representation on every platform.

pub(super) const PANE: &str = "@herdr/webview";

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(super) use self::windows::WebViews;

#[cfg(not(windows))]
mod unsupported {
    use super::super::*;

    #[derive(Default)]
    pub(in crate::window) struct WebViews;

    impl AppWindow {
        pub(in crate::window) fn new_webview_tab(
            &mut self,
            _space: Option<String>,
            _name: &str,
            _url: &Value,
            _args: &Value,
            _focus: bool,
        ) -> Result<Value, String> {
            Err("WebView tabs are available on Windows".into())
        }

        pub(in crate::window) fn render_webview(
            &self,
            _node: &Node,
            _focused: &HashSet<String>,
        ) -> AnyElement {
            div()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .text_color(c("dim"))
                .child("WebView tabs are available on Windows.")
                .into_any_element()
        }

        pub(in crate::window) fn webview_frame(&self) -> Option<AnyElement> {
            let _ = &self.webviews;
            None
        }

        pub(in crate::window) fn webview_notification_frame(&self) -> Option<AnyElement> {
            None
        }
    }
}

#[cfg(not(windows))]
pub(super) use self::unsupported::WebViews;
