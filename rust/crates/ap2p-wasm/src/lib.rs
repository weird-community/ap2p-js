#![deny(unsafe_code)]

//! WebAssembly bindings for `ap2p-core`.
//!
//! - `bindgen` feature (default): `wasm-bindgen` bindings for JS/TS and ClojureScript.
//! - `wazero` feature: pure raw `extern "C"` guest-buffer RPC for zero-cgo Go (`wazero`).

#[cfg(feature = "bindgen")]
mod bindgen;
#[cfg(feature = "bindgen")]
pub use bindgen::*;

#[cfg(feature = "wazero")]
pub mod wazero;
