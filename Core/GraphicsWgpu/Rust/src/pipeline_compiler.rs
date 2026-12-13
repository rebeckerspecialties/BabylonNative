use std::{
    io,
    sync::{mpsc, Arc, Mutex},
    thread,
};

type CompileJob = Box<dyn FnOnce() + Send>;

/// Bounded background compiler pool per renderer. Dropping the sender closes the channel
/// so idle workers exit once accepted work drains; jobs own their device inputs and never
/// touch the renderer or JS runtime.
pub(crate) struct PipelineCompiler(mpsc::Sender<CompileJob>);

impl PipelineCompiler {
    pub(crate) fn new() -> io::Result<Self> {
        let workers = thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(2)
            .clamp(2, 4);
        Self::with_workers(workers)
    }

    fn with_workers(workers: usize) -> io::Result<Self> {
        let (tx, rx) = mpsc::channel::<CompileJob>();
        let shared_rx = Arc::new(Mutex::new(rx));
        for index in 0..workers.max(1) {
            let rx = Arc::clone(&shared_rx);
            thread::Builder::new()
                .name(format!("WebGPU compiler {index}"))
                .spawn(move || loop {
                    let job = {
                        let guard = match rx.lock() {
                            Ok(guard) => guard,
                            Err(poisoned) => poisoned.into_inner(),
                        };
                        guard.recv()
                    };
                    match job {
                        Ok(compile) => compile(),
                        Err(_) => break,
                    }
                })?;
        }
        Ok(Self(tx))
    }

    pub(crate) fn submit(&self, compile: impl FnOnce() + Send + 'static) -> Result<(), String> {
        self.0
            .send(Box::new(compile))
            .map_err(|_| "WebGPU compiler stopped".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn stalled_driver_does_not_block_owner_or_parallel_workers() {
        let compiler = PipelineCompiler::with_workers(2).unwrap();
        let (tx, ids) = mpsc::channel();
        let (release, gate) = mpsc::channel();
        let first = tx.clone();
        compiler
            .submit(move || {
                first.send(thread::current().id()).unwrap();
                gate.recv_timeout(Duration::from_secs(5)).unwrap();
            })
            .unwrap();
        let first_worker = ids.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_ne!(first_worker, thread::current().id());
        // A second compile job executes immediately on the other worker without waiting on the stalled job.
        compiler
            .submit(move || tx.send(thread::current().id()).unwrap())
            .unwrap();
        let second_worker = ids.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_ne!(second_worker, thread::current().id());
        assert_ne!(second_worker, first_worker);
        drop(compiler);
        release.send(()).unwrap();
        assert!(matches!(
            ids.recv_timeout(Duration::from_secs(5)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
    }
}
