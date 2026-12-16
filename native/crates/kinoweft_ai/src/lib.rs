//! Native client for the KinoWeft gateway and local, workspace-scoped conversation state.
//! No UI, telemetry, upstream model credentials or background project indexing.

#![forbid(unsafe_code)]

pub mod agent;
pub mod api;
pub mod history;
pub mod turn;

pub mod bridge;
pub mod coding;
pub mod policy;
