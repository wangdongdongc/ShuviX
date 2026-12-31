# Embedded ripgrep 16.0.0

The source is the [ripgrep 16.0.0 crate](https://static.crates.io/crates/ripgrep/ripgrep-16.0.0.crate),
SHA-256 `bc0622e53bb9c097500ebbd2db7f00e4ec332cd1a2432cad3f127ee21655f41b`.
See COPYING, LICENSE-MIT and UNLICENSE. Include the license in distributed notices.

To update, replace src with upstream crates/core (including the help and completion
templates), refresh the licenses and dependencies from the published manifest,
and retain these adaptations:

- Private library crate with src/main.rs as its root, no binary or build.rs.
  Keep the upstream version for `rg --version`. The outer executable owns linking.
- Expose main as public. Remove the musl global jemalloc declaration and its
  comment to preserve the host allocator. Leave optional PCRE2 disabled.
- Only call main on process startup under the rg name. It reads process arguments,
  initializes global state and can terminate the process.

The standalone daemon adds a private link directory at the end of child PATHs.
This preserves installed rg versions. Unix uses a symbolic link. Windows uses
a hard link, falling back to a private copy across volumes. A cleared environment
without PATH stays cleared. The iOS static library does not install this CLI.

Verify with `cargo test --test embedded_rg` from crates/shuvix-execd, refresh
the version assertion, and build the desktop and Linux musl targets.
