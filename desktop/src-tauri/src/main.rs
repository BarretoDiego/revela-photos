#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    selfstream_desktop::run(
        selfstream_desktop::AppSpec {
            slug: "revela-photos",
            legacy_scheme: Some("fototeca"),
            display_name: "Revela Photos",
            gateway_port: 48480, // 40000 + 8480
            api_prefixes: &["/v1/", "/.well-known/", "/healthz"],
            background: false,
        },
        tauri::generate_context!(),
    );
}
