# Third-Party Notices — Wonder Dev Engine

The Wonder Dev engine (`wonder-dev` workspace) is licensed under the MIT License
(see LICENSE). It is written in Rust and depends on the following third-party
crates. All licenses are permissive and compatible with MIT.

## Direct dependencies

| Crate | Version | License |
|---|---|---|
| serde | 1.x | MIT OR Apache-2.0 |
| serde_json | 1.x | MIT OR Apache-2.0 |
| ignore | 0.4.x | Unlicense OR MIT |
| notify | 8.x | CC0-1.0 |
| tiny_http | 0.12.x | MIT OR Apache-2.0 |
| tempfile | 3.x | MIT OR Apache-2.0 |

## Notable transitive dependencies

| Crate | License |
|---|---|
| walkdir | Unlicense OR MIT |
| inotify | ISC |
| mio | MIT |

Full license texts are available in the source repositories of each crate
(https://crates.io). Dependency versions are pinned in `Cargo.lock`.
