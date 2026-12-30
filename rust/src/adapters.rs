//! The adapters of this app. iOS loads no code at run time, so they are part of the library.

use plugin_core::{PluginManager, PluginResult};

/// Takes them in. To leave one out, remove its line here and in `Cargo.toml`.
pub(crate) fn take_in(plugins: &PluginManager) -> PluginResult<()> {
    let adapters = [
        adapter_caldav_plugin::linked(),
        adapter_dropbox_plugin::linked(),
        adapter_ews_plugin::linked(),
        adapter_ftp_plugin::linked(),
        adapter_google_plugin::linked(),
        adapter_ical_plugin::linked(),
        adapter_microsoft_graph_plugin::linked(),
        adapter_sftp_plugin::linked(),
        adapter_todoist_plugin::linked(),
        adapter_vikunja_plugin::linked(),
        adapter_webdav_plugin::linked(),
        adapter_webex_plugin::linked(),
    ];
    adapters
        .into_iter()
        .try_for_each(|adapter| plugins.register_linked(adapter))
}

#[test]
fn the_adapters_get_along() {
    let plugins = PluginManager::new(cal_core::VERSION);
    take_in(&plugins).expect("each is taken in");
    let host = host_core::builtin_adapters::builtin_manifests();
    adapter_checks::together(&plugins, host, &["de", "en"]);
}
