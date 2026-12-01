use std::io::{BufRead, IsTerminal};
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use guard_local::commands::{self, Failure, INSTALL_HINT, VERSION};
use guard_local::config;
use guard_local::device_client::DeviceClient;
use guard_local::login::{self, SystemClock};
use guard_local::paths::Paths;
use guard_local::service;
use guard_local::service::NOT_SET_UP_EXIT;
use guard_local::service::launchd::UNDER_LAUNCHD_VAR;
use guard_local::token_store::Keyring;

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
    /// Links this laptop to your Team: you approve a code on Warden, and the Device token goes in the OS keyring.
    Login {
        /// Your Team's id.
        #[arg(long, value_name = "Team id")]
        team: Option<String>,
        /// company or personal; asked on the terminal when it's left out.
        #[arg(long, value_name = "company|personal")]
        kind: Option<String>,
    },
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
        Err(error) => return fail(&Failure::new(error.to_string())),
    };
    let manager = service::for_this_os();
    let mut stdout = std::io::stdout();
    let result = match cli.command {
        Command::Run => run(&paths),
        Command::Status => {
            return match commands::status(&paths, manager.as_ref(), &mut stdout) {
                Ok(true) => ExitCode::SUCCESS,
                Ok(false) => ExitCode::from(1),
                Err(failure) => fail(&failure),
            };
        }
        Command::Login { team, kind } => login(&paths, team.as_deref(), kind.as_deref()),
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
        } => commands::uninstall(&paths, manager.as_ref(), &Keyring::new(), &mut stdout),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => fail(&failure),
    }
}

/// `guard-local login`, with no async runtime: the keyring is blocking, and mustn't be called from inside one
/// (docs/research/guard-local.md, recommendation 8).
fn login(paths: &Paths, team: Option<&str>, kind: Option<&str>) -> Result<(), Failure> {
    let client = DeviceClient::new().map_err(Failure::new)?;
    let stdin = std::io::stdin();
    let mut terminal = stdin.is_terminal().then(|| stdin.lock());
    let request = login::Request {
        team,
        kind,
        as_root: running_as_root(),
        terminal: terminal.as_mut().map(|lock| lock as &mut dyn BufRead),
    };
    login::login(
        paths,
        request,
        &client,
        &Keyring::new(),
        &SystemClock::new(),
        &mut std::io::stdout(),
        &mut std::io::stderr(),
    )
}

fn fail(failure: &Failure) -> ExitCode {
    eprintln!("guard-local: {}", failure.message);
    ExitCode::from(u8::try_from(failure.code).unwrap_or(1))
}

fn running_as_root() -> bool {
    // SAFETY: geteuid has no preconditions and can't fail.
    unsafe { libc::geteuid() == 0 }
}

/// The running binary's own path, which the unit runs. Not resolved through symlinks, so a link the install
/// script points at a new version keeps working.
fn current_exe() -> Result<std::path::PathBuf, Failure> {
    std::env::current_exe()
        .map_err(|error| Failure::new(format!("couldn't find this binary's own path: {error}")))
}

/// Logs one line, then stays up until SIGTERM or SIGINT, and exits 0. With no config, or an invalid one, it isn't
/// set up: starting it again wouldn't help, so it exits in a way the service manager doesn't restart. A config it
/// couldn't read for another reason (EIO, too many open files) exits 1, which systemd restarts.
fn run(paths: &Paths) -> Result<(), Failure> {
    let config = match config::load(paths) {
        Ok(Some(config)) => config,
        Ok(None) => {
            return not_set_up(format!(
                "not set up: there's no config at {}. {INSTALL_HINT}",
                paths.config_file().display()
            ));
        }
        Err(error) if config::means_not_set_up(&error) => {
            return not_set_up(format!("not set up: {error}. {INSTALL_HINT}"));
        }
        Err(error) => return Err(Failure::new(error.to_string())),
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| Failure::new(format!("couldn't start: {error}")))?;
    runtime.block_on(async {
        use tokio::signal::unix::{SignalKind, signal};
        let listen = |kind| signal(kind).map_err(|error| Failure::new(error.to_string()));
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

/// `run` isn't set up: exit `NOT_SET_UP_EXIT`, which the systemd unit lists in both RestartPreventExitStatus (so
/// it isn't restarted) and SuccessExitStatus (so the unit isn't left `failed`).
fn not_set_up(message: String) -> Result<(), Failure> {
    // launchd's KeepAlive can't skip one exit code the way systemd's RestartPreventExitStatus does, but it doesn't
    // restart a clean exit: under launchd, exit 0 so it doesn't start `run` again every 10 seconds.
    if std::env::var_os(UNDER_LAUNCHD_VAR).is_some() {
        eprintln!("guard-local: {message}");
        return Ok(());
    }
    Err(Failure::new(message).with_code(NOT_SET_UP_EXIT.into()))
}
