use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use anyhow::{Context, Result};
use portable_pty::{
    native_pty_system, CommandBuilder, PtySize, PtySystem,
    MasterPty, Child,
};
use tokio::sync::mpsc;
use std::io::{Read, Write};
use tauri::{AppHandle, Emitter};
use serde::Serialize;

type BoxedMasterPty = Box<dyn MasterPty + Send>;
type BoxedChild = Box<dyn Child + Send + Sync>;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyOutputPayload {
    session_id: String,
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyExitPayload {
    session_id: String,
    code: Option<i32>,
}

struct PtySession {
    master: BoxedMasterPty,
    child: BoxedChild,
    writer: mpsc::UnboundedSender<Vec<u8>>,
    _reader_handle: tokio::task::JoinHandle<()>,
    _writer_handle: tokio::task::JoinHandle<()>,
}

impl PtySession {
    fn new(
        master: BoxedMasterPty,
        child: BoxedChild,
        writer: mpsc::UnboundedSender<Vec<u8>>,
        reader_handle: tokio::task::JoinHandle<()>,
        writer_handle: tokio::task::JoinHandle<()>,
    ) -> Self {
        Self {
            master,
            child,
            writer,
            _reader_handle: reader_handle,
            _writer_handle: writer_handle,
        }
    }
}

pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    pty_system: Box<dyn PtySystem + Send>,
    app_handle: Option<AppHandle>,
}

impl Default for PtyManager {
    fn default() -> Self {
        let pty_system = native_pty_system();
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            pty_system,
            app_handle: None,
        }
    }
}

impl PtyManager {
    pub fn set_app_handle(&mut self, app_handle: AppHandle) {
        self.app_handle = Some(app_handle);
    }

    fn emit_exit(&self, session_id: &str, code: Option<i32>) {
        if let Some(app) = &self.app_handle {
            let payload = PtyExitPayload {
                session_id: session_id.to_string(),
                code,
            };
            let _ = app.emit("pty:exit", payload);
        }
    }

    pub fn spawn(&self, session_id: String, program: String, cols: u16, rows: u16) -> Result<()> {
        let mut sessions = self.sessions.lock().unwrap();
        
        if sessions.contains_key(&session_id) {
            anyhow::bail!("Session {} already exists", session_id);
        }

        let pair = self.pty_system.openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        }).context("Failed to open PTY")?;

        let mut cmd = CommandBuilder::new(&program);
        #[cfg(windows)]
        {
            if program == "cmd.exe" {
                cmd = CommandBuilder::new("cmd.exe");
            }
        }

        let child = pair.slave.spawn_command(cmd)
            .context("Failed to spawn command")?;

        let master = pair.master;
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();

        // Clone master for reader and writer
        let reader = master.try_clone_reader()
            .context("Failed to clone reader")?;
        let writer = master.take_writer()
            .context("Failed to take writer")?;

        // Wrap reader/writer in Arc<Mutex> to share across loop iterations
        let reader = Arc::new(Mutex::new(reader));
        let writer = Arc::new(Mutex::new(writer));

        let session_id_clone = session_id.clone();
        let sessions_clone = self.sessions.clone();
        let reader_clone = reader.clone();
        let app_handle = self.app_handle.clone();

        // Reader task - reads from PTY and emits events
        let reader_handle = tokio::spawn(async move {
            loop {
                let reader = reader_clone.clone();
                let app_handle = app_handle.clone();
                let session_id = session_id_clone.clone();
                
                // Read in a blocking task and return the data
                let read_result = tokio::task::spawn_blocking(move || {
                    let mut reader = reader.lock().unwrap();
                    let mut buf = vec![0u8; 8192];
                    let n = reader.read(&mut buf);
                    (n, buf)
                }).await;
                
                match read_result {
                    Ok((Ok(0), _)) => break, // EOF
                    Ok((Ok(n), buf)) => {
                        // Emit output event to frontend with actual data
                        if let Some(app) = &app_handle {
                            if let Ok(s) = std::str::from_utf8(&buf[..n]) {
                                let payload = PtyOutputPayload {
                                    session_id: session_id.clone(),
                                    data: s.to_string(),
                                };
                                let _ = app.emit("pty:output", payload);
                            }
                        }
                    }
                    Ok((Err(e), _)) => {
                        log::error!("PTY read error for session {}: {}", session_id_clone, e);
                        break;
                    }
                    Err(e) => {
                        log::error!("PTY read task error for session {}: {}", session_id_clone, e);
                        break;
                    }
                }
            }
            
            // Emit exit event
            if let Some(app) = &app_handle {
                let _ = app.emit("pty:exit", PtyExitPayload {
                    session_id: session_id_clone.clone(),
                    code: None,
                });
            }
            
            // Clean up session on EOF
            let mut sessions = sessions_clone.lock().unwrap();
            sessions.remove(&session_id_clone);
        });

        let _session_id_clone = session_id.clone();
        let writer_clone = writer.clone();

        // Writer task - writes data to PTY
        let writer_handle = tokio::spawn(async move {
            while let Some(data) = rx.recv().await {
                let writer = writer_clone.clone();
                let data_clone = data.clone();
                let write_result = tokio::task::spawn_blocking(move || {
                    let mut writer = writer.lock().unwrap();
                    writer.write_all(&data_clone)
                }).await;
                
                match write_result {
                    Ok(Ok(_)) => {
                        let writer = writer_clone.clone();
                        let flush_result = tokio::task::spawn_blocking(move || {
                            let mut writer = writer.lock().unwrap();
                            writer.flush()
                        }).await;
                        
                        if let Ok(Err(e)) = flush_result {
                            log::error!("PTY flush error: {}", e);
                            break;
                        } else if let Err(e) = flush_result {
                            log::error!("PTY flush task error: {}", e);
                            break;
                        }
                    }
                    Ok(Err(e)) => {
                        log::error!("PTY write error: {}", e);
                        break;
                    }
                    Err(e) => {
                        log::error!("PTY write task error: {}", e);
                        break;
                    }
                }
            }
        });

        let session = PtySession::new(
            master, 
            child, 
            tx, 
            reader_handle, 
            writer_handle
        );
        sessions.insert(session_id, session);

        Ok(())
    }

    pub fn write(&self, session_id: &str, data: String) -> Result<()> {
        let sessions = self.sessions.lock().unwrap();
        let session = sessions.get(session_id)
            .ok_or_else(|| anyhow::anyhow!("Session {} not found", session_id))?;
        
        session.writer.send(data.into_bytes())
            .map_err(|_| anyhow::anyhow!("Failed to send data to PTY writer"))?;
        
        Ok(())
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<()> {
        let sessions = self.sessions.lock().unwrap();
        let session = sessions.get(session_id)
            .ok_or_else(|| anyhow::anyhow!("Session {} not found", session_id))?;
        
        session.master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        }).context("Failed to resize PTY")?;
        
        Ok(())
    }

    pub fn kill(&self, session_id: &str) -> Result<()> {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(mut session) = sessions.remove(session_id) {
            // Try to kill the child process, ignore errors (idempotent)
            let _ = session.child.kill();
            // Emit exit event for frontend cleanup
            self.emit_exit(session_id, None);
            Ok(())
        } else {
            // Session already gone - idempotent
            Ok(())
        }
    }
}