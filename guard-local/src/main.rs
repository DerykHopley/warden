use std::process::ExitCode;

use clap::{Parser, Subcommand};
use guard_local::commands::{self, Failure, VERSION};
use guard_local::config;
use guard_local::paths::Paths;
use guard_local::service;

/// Guard Local: Warden's service on this laptop.
#[derive(Parser)]
#[command(name = "guard-local", version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// What the user service runs: stays up until it's stopped.
    Run,
    /// Shows the version, the Warden URL, the service and whether this Device is linked; exits 0 only when running.
    Status,
    /// Installs or removes the user service.
    Service {
        #[command(subcommand)]
        action: ServiceAction,
    },
}

#[derive(Subcommand)]
enum ServiceAction {
    /// Writes the config and the user service, and starts it. Run again, it replaces both.
    Install {
        /// Warden's origin, like https://warden.example.com.
        #[arg(long)]
        warden_url: String,
    },
    /// Stops the service and removes it, its config and its state. The binary stays.
    Uninstall,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let paths = match Paths::from_env() {
        Ok(paths) => paths,
        Err(error) => {
            return fail(&Failure {
                code: 1,
                message: error.to_string(),
            });
        }
    };
    let manager = service::for_this_os();
    let mut stdout = std::io::stdout();
    let result = match cli.command {
        Command::Run => run(&paths),
        Command::Status => {
            commands::status(&paths, manager.as_ref(), &mut stdout).and_then(|running| {
                if running {
                    Ok(())
                } else {
                    Err(Failure {
                        code: 1,
                        message: String::new(),
                    })
                }
            })
        }
        Command::Service {
            action: ServiceAction::Install { warden_url },
        } => current_exe().and_then(|exe| {
            commands::install(
                &paths,
                manager.as_ref(),
                &warden_url,
                &exe,
                running_as_root(),
                &mut stdout,
            )
        }),
        Command::Service {
            action: ServiceAction::Uninstall,
        } => commands::uninstall(&paths, manager.as_ref(), &mut stdout),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => fail(&failure),
    }
}

fn fail(failure: &Failure) -> ExitCode {
    if !failure.message.is_empty() {
        eprintln!("guard-local: {}", failure.message);
    }
    ExitCode::from(u8::try_from(failure.code).unwrap_or(1))
}

fn running_as_root() -> bool {
    // SAFETY: geteuid has no preconditions and can't fail.
    unsafe { libc::geteuid() == 0 }
}

/// The running binary's own path, which the unit runs.
fn current_exe() -> Result<std::path::PathBuf, Failure> {
    std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .map_err(|error| Failure {
            code: 1,
            message: format!("couldn't find this binary's own path: {error}"),
        })
}

/// Logs one line, then stays up until SIGTERM or SIGINT, and exits 0.
fn run(paths: &Paths) -> Result<(), Failure> {
    let config = match config::load(paths) {
        Ok(Some(config)) => config,
        Ok(None) => {
            return Err(Failure {
                code: 2,
                message: format!(
                    "not set up: there's no config at {}. Run `guard-local service install --warden-url <url>` \
                     (the install command from Warden runs it for you).",
                    paths.config_file().display()
                ),
            });
        }
        Err(error) => {
            return Err(Failure {
                code: 1,
                message: error.to_string(),
            });
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| Failure {
            code: 1,
            message: format!("couldn't start: {error}"),
        })?;
    runtime.block_on(async {
        use tokio::signal::unix::{SignalKind, signal};
        let listen = |kind| {
            signal(kind).map_err(|error| Failure {
                code: 1,
                message: format!("{error}"),
            })
        };
        let mut terminate = listen(SignalKind::terminate())?;
        let mut interrupt = listen(SignalKind::interrupt())?;
        // Logged once the handlers are in place, so a stop sent after this line is always a clean one.
        eprintln!(
            "guard-local {VERSION} running, for Warden at {}",
            config.warden_url
        );
        tokio::select! {
            _ = terminate.recv() => eprintln!("guard-local: stopping on SIGTERM"),
            _ = interrupt.recv() => eprintln!("guard-local: stopping on SIGINT"),
        }
        Ok(())
    })
}
