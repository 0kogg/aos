//! Minimal metrics surface. Structured logs are emitted through `tracing`;
//! this module holds shared helpers for counters/timings that services can log.

use std::time::Instant;

/// A simple timing guard that logs elapsed milliseconds on drop.
pub struct Timer {
    label: &'static str,
    start: Instant,
}

impl Timer {
    pub fn start(label: &'static str) -> Self {
        Self {
            label,
            start: Instant::now(),
        }
    }
}

impl Drop for Timer {
    fn drop(&mut self) {
        tracing::debug!(
            label = self.label,
            elapsed_ms = self.start.elapsed().as_millis() as u64
        );
    }
}
