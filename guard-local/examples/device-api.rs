//! Rewrites `src/device_api.rs` from the Device API's OpenAPI document:
//!   guard-local/scripts/cargo.sh run --example device-api
//! Run it after `pnpm --filter @warden/contracts openapi`; the drift test in `tests/device_api.rs` fails until then.

#[path = "../tests/support/device_api_generator.rs"]
mod generator;

fn main() {
    let module = match generator::render(&generator::document_path()) {
        Ok(module) => module,
        Err(message) => {
            eprintln!("device-api: {message}");
            std::process::exit(1);
        }
    };
    let path = generator::module_path();
    if let Err(error) = std::fs::write(&path, module) {
        eprintln!("device-api: can't write {} ({error})", path.display());
        std::process::exit(1);
    }
    println!("wrote guard-local/src/device_api.rs");
}
