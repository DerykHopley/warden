//! Fixtures shared by more than one module's unit tests.

pub mod laptop;
pub mod relative_uv;
pub mod warden_stub;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

/// Writes `text` to `file`, making its folder first, and makes it executable.
pub fn executable(file: &Path, text: &str) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
}
