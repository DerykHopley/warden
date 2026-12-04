use std::io::{BufRead, IsTerminal};
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use guard_local::commands::{self, Failure, VERSION};
use guard_local::config::{self, Unusable};
use guard_local::device_client::DeviceClient;
use guard_local::hook;
use guard_local::langfuse::checks::Checks;
use guard_local::langfuse::{self, HeldTarget, LangfuseRound, TraceWiring, relay};
use guard_local::login::{self, Clock, SystemClock};
use guard_local::origin::Origin;
use guard_local::paths::{CLAUDE_CONFIG_DIR, Paths};
use guard_local::report::ORG_VAR;
use guard_local::reporter::{Intervals, Reporter, Setup};
use guard_local::safeagents;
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
    /// What Claude Code runs on each event: sends the event on stdin to Warden when its login org is allowed.
    /// Always exits 0, within 4 seconds, and prints nothing.
    Hook,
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
    if let Command::Hook = cli.command {
        hook();
        return ExitCode::SUCCESS;
    }
    let paths = match Paths::from_env() {
        Ok(paths) => paths,
        Err(error) => return fail(&Failure::new(error.to_string())),
    };
    let manager = service::for_this_os();
    let mut stdout = std::io::stdout();
    let result = match cli.command {
        Command::Run => run(&paths),
        Command::Status => {
            // The keyring and Warden are asked only for a linked laptop, and together get a few seconds.
            let api = DeviceClient::waiting_at_most(commands::STATUS_WAIT);
            return match commands::status(
                &paths,
                manager.as_ref(),
                std::sync::Arc::new(Keyring::new()),
                std::sync::Arc::new(api),
                commands::STATUS_WAIT,
                &mut stdout,
            ) {
                Ok(true) => ExitCode::SUCCESS,
                Ok(false) => ExitCode::from(1),
                Err(failure) => fail(&failure),
            };
        }
        // Run above, before the root folder is needed.
        Command::Hook => Ok(()),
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
                std::env::var_os("PATH").as_deref(),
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
/// The HTTP client is made on login's first request, after its local checks.
fn login(paths: &Paths, team: Option<&str>, kind: Option<&str>) -> Result<(), Failure> {
    let stdin = std::io::stdin();
    let mut terminal = stdin.is_terminal().then(|| stdin.lock());
    // The laptop user the hook sends; unset (or not UTF-8), the login goes on with no link.
    let user = std::env::var("USER").ok();
    // Read here, in the person's shell: the service starts with its manager's environment, never this one.
    // As raw bytes: one that isn't valid UTF-8 is still set, and keeps Guard Local out of the path (#964).
    let shell_base_url = std::env::var_os("ANTHROPIC_BASE_URL");
    // The Claude Code settings folder this shell's sessions use, which login routes (#930).
    let claude_config_dir = std::env::var_os(CLAUDE_CONFIG_DIR);
    // What Claude Code's hook runs, found before anything is asked of Warden.
    let binary = current_exe()?;
    let request = login::Request {
        team,
        kind,
        user_name: user.as_deref(),
        shell_base_url: shell_base_url.as_deref(),
        claude_config_dir: claude_config_dir.as_deref(),
        // Only the names of the developer's own telemetry variables are kept, never a value.
        shell_vars: std::env::vars_os().collect(),
        as_root: running_as_root(),
        terminal: terminal.as_mut().map(|lock| lock as &mut dyn BufRead),
        binary: &binary,
    };
    login::login(
        paths,
        request,
        &DeviceClient::new(),
        &Keyring::new(),
        &SystemClock::new(),
        &mut std::io::stdout(),
        &mut std::io::stderr(),
    )
}

/// `guard-local hook`, with no async runtime (the keyring is blocking). With no root folder there's nothing to send
/// with, and it still exits 0: it must never get in Claude Code's way.
fn hook() {
    hook::quiet_panics();
    let Ok(paths) = Paths::from_env() else {
        return;
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let setup = hook::Setup {
        paths,
        api: std::sync::Arc::new(DeviceClient::waiting_at_most(hook::HOOK_WAIT)),
        tokens: std::sync::Arc::new(Keyring::new()),
        org_var: std::env::var_os(ORG_VAR),
        config_dir: std::env::var_os(CLAUDE_CONFIG_DIR),
        now,
        relay: Some(langfuse::relay_address()),
    };
    hook::run(
        setup,
        Box::new(std::io::stdin()),
        hook::HOOK_WAIT,
        &mut std::io::stderr(),
    );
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

/// Logs one line, starts the reports and SafeAgents' supervisor, then stays up until SIGTERM or SIGINT, stops
/// SafeAgents, and exits 0. With no config, or an invalid one, it isn't
/// set up: starting it again wouldn't help, so it exits in a way the service manager doesn't restart. A config it
/// couldn't read for another reason (EIO, too many open files) exits 1, which systemd restarts. Before anything can
/// fail, it takes out a base URL of Guard Local's a killed run left in Claude Code's settings.
fn run(paths: &Paths) -> Result<(), Failure> {
    safeagents::take_ours_out_at_start(paths);
    let config = match config::load_or_not_set_up(paths) {
        Ok(config) => config,
        Err(Unusable::NotSetUp(message)) => return not_set_up(message),
        Err(Unusable::Unreadable(message)) => return Err(Failure::new(message)),
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| Failure::new(format!("couldn't start: {error}")))?;
    let supervisor = runtime.block_on(async {
        use tokio::signal::unix::{SignalKind, signal};
        let listen = |kind| signal(kind).map_err(|error| Failure::new(error.to_string()));
        let mut terminate = listen(SignalKind::terminate())?;
        let mut interrupt = listen(SignalKind::interrupt())?;
        // Logged once the handlers are in place, so a stop sent after this line is always a clean one.
        eprintln!(
            "guard-local {VERSION} running, for Warden at {}",
            config.warden_url
        );
        start_reporter(paths.clone(), config.warden_url.clone())?;
        // What the Langfuse round tells SafeAgents' supervisor, which puts Claude Code's trace variables in or out.
        let wiring = TraceWiring::default();
        start_langfuse(paths.clone(), config.warden_url.clone(), wiring.clone());
        // SafeAgents failing to start never stops the reports: Guard Local runs on without it.
        let supervisor = match safeagents::Supervisor::start(
            paths,
            config.uv.clone(),
            safeagents::upstream(),
            wiring,
        ) {
            Ok(supervisor) => Some(supervisor),
            Err(error) => {
                safeagents::supervisor_failed(paths, &error);
                None
            }
        };
        tokio::select! {
            _ = terminate.recv() => eprintln!("guard-local: stopping on SIGTERM"),
            _ = interrupt.recv() => eprintln!("guard-local: stopping on SIGINT"),
        }
        Ok(supervisor)
    })?;
    // Stopped before `run` exits, so SafeAgents never outlives Guard Local.
    if let Some(supervisor) = supervisor {
        supervisor.stop();
    }
    Ok(())
}

/// Starts the reports and the heartbeat on a thread of their own: the keyring and `DeviceClient` block, so they never
/// run on the runtime's thread (docs/research/guard-local.md, recommendation 8). The thread isn't joined: SIGTERM ends
/// the process, with exit 0, even while a request is out.
fn start_reporter(paths: Paths, warden: Origin) -> Result<(), Failure> {
    let binary = current_exe()?;
    std::thread::Builder::new()
        .name("reporter".to_owned())
        .spawn(move || {
            let (api, tokens, clock) = (DeviceClient::new(), Keyring::new(), SystemClock::new());
            let setup = Setup {
                paths: &paths,
                warden,
                api: &api,
                tokens: &tokens,
                binary,
                org_var: std::env::var_os(ORG_VAR),
                intervals: Intervals::from_env(),
            };
            Reporter::new(setup, clock.now()).run_forever(&clock, &mut std::io::stderr())
        })
        .map(drop)
        .map_err(|error| Failure::new(format!("couldn't start the reports: {error}")))
}

/// Starts the Langfuse round on a thread of its own, beside the reporter: it reads the profile at once and each
/// heartbeat interval, holds a Company device's Langfuse target in memory, and binds the trace relay on
/// `127.0.0.1:RELAY_PORT` at its first round (or a later one, while another program holds the port). Not joined, like
/// the reporter's. A thread that doesn't start is logged, and the reports, the heartbeat and SafeAgents run on without
/// it, as they do without SafeAgents' supervisor.
fn start_langfuse(paths: Paths, warden: Origin, wiring: TraceWiring) {
    let started = std::thread::Builder::new()
        .name("langfuse".to_owned())
        .spawn(move || {
            let (api, tokens, clock) = (DeviceClient::new(), Keyring::new(), SystemClock::new());
            let held = HeldTarget::default();
            let waits = relay::Waits::default();
            let mut relay = relay::Relay::new(
                held.clone(),
                langfuse::test_host(),
                waits,
                Box::new(std::io::stderr()),
            );
            // The SafeAgents checks the relay takes go to Langfuse from a thread of their own. One that doesn't start
            // leaves the relay taking traces alone.
            let checks = Checks::new(
                held.clone(),
                langfuse::test_host(),
                waits.forward,
                Box::new(std::io::stderr()),
            );
            match checks.start() {
                Ok(checks) => relay = relay.with_checks(checks),
                Err(error) => eprintln!(
                    "guard-local: couldn't start the SafeAgents checks' thread, so no check goes to Langfuse: {error}"
                ),
            }
            let setup = langfuse::Setup {
                paths: &paths,
                warden,
                api: &api,
                tokens: &tokens,
                interval: Intervals::from_env().heartbeat,
            };
            let listen = relay::RelayListen::new(langfuse::relay_address(), relay);
            LangfuseRound::new(setup, held, wiring, Some(listen))
                .run_forever(&clock, &mut std::io::stderr())
        });
    if let Err(error) = started {
        eprintln!(
            "guard-local: couldn't start the Langfuse round, so no traces are relayed: {error}"
        );
    }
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
