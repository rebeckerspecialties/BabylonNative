use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::Instant;

pub(super) static STATS: Contention = Contention::new();

pub(super) struct Contention {
    count: AtomicU64,
    nanos: AtomicU64,
    max_nanos: AtomicU64,
}

impl Contention {
    const fn new() -> Self {
        Self {
            count: AtomicU64::new(0),
            nanos: AtomicU64::new(0),
            max_nanos: AtomicU64::new(0),
        }
    }

    pub(super) fn acquire<'a, T>(&self, lock: &'a Mutex<T>) -> MutexGuard<'a, T> {
        self.acquire_with_clock(lock, Instant::now)
    }

    fn acquire_with_clock<'a, T>(
        &self,
        lock: &'a Mutex<T>,
        clock: impl FnOnce() -> Instant,
    ) -> MutexGuard<'a, T> {
        match lock.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(e)) => e.into_inner(),
            Err(TryLockError::WouldBlock) => {
                let start = clock();
                let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                let elapsed = start.elapsed().as_nanos() as u64;
                self.count.fetch_add(1, Relaxed);
                self.nanos.fetch_add(elapsed, Relaxed);
                self.max_nanos.fetch_max(elapsed, Relaxed);
                guard
            }
        }
    }

    // Each counter is cumulative; consecutive reads are not an atomic transaction.
    pub(super) fn snapshot(&self) -> (u64, u64, u64) {
        (
            self.count.load(Relaxed),
            self.nanos.load(Relaxed),
            self.max_nanos.load(Relaxed),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn fast_path_does_not_read_clock() {
        let lock = Mutex::new(0);
        let stats = Contention::new();
        *stats.acquire_with_clock(&lock, || panic!("uncontended clock read")) = 1;
        assert_eq!(stats.snapshot(), (0, 0, 0));
    }

    #[test]
    fn waits_are_charged_to_acquisition_not_hold_time() {
        let stats = Contention::new();
        let lock = Mutex::new(0);
        std::thread::scope(|scope| {
            let guard = lock.lock().unwrap();
            let (started, notified) = mpsc::sync_channel(0);
            let worker = scope.spawn(|| {
                let mut guard = stats.acquire_with_clock(&lock, move || {
                    let start = Instant::now();
                    started.send(()).unwrap();
                    start
                });
                *guard = 7;
            });
            notified.recv().unwrap();
            assert_eq!(stats.snapshot(), (0, 0, 0));
            drop(guard);
            worker.join().unwrap();
        });
        assert_eq!(*lock.lock().unwrap(), 7);
        let (count, sum, max) = stats.snapshot();
        assert_eq!(count, 1);
        assert_eq!(sum, max);
        assert!(sum > 0);
    }
}
