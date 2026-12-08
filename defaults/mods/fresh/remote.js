const inspect = `
if ! command -v -- "$1" >/dev/null 2>&1; then
  exit 127
fi
exec "$1" --help
`;

export async function checkFresh(exec, { machine, root }, executable) {
  const result = await exec("sh", ["-c", inspect, "sh", executable], { cwd: root, on: machine });
  if (result.code === 127) {
    throw new Error(`Fresh executable not found on ${machine}. Install web-enabled Fresh or set its executable path for this host.`);
  }
  if (result.code !== 0) {
    throw new Error(`Could not inspect Fresh on ${machine}: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  if (!/^\s+--web(?:\s|\[|$)/m.test(result.stdout)) {
    throw new Error(`Fresh on ${machine} lacks web support. Set the path to a web-enabled build for this host.`);
  }
}

// Lock by the canonical project and SSH target. Record process start time as
// well as its PID so a stale file cannot select an unrelated process.
const withProjectLock = `
set -eu
umask 077
project=$(pwd -P)
if command -v sha256sum >/dev/null 2>&1; then
  key=$(printf '%s\\0%s' "$2" "$project" | sha256sum)
else
  key=$(printf '%s\\0%s' "$2" "$project" | shasum -a 256)
fi
key=\${key%% *}
state=\${XDG_STATE_HOME:-"$HOME/.local/state"}/herdr-fresh/$key
mkdir -p "$state"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$state/launch.lock"
  flock -w 12 9 || { printf '%s\\n' 'Could not lock this Fresh project for launch.' >&2; exit 1; }
  exec sh -c "$4" sh "$1" "$3" "$state" "$key" "$5" "$6" "$7"
fi
if command -v perl >/dev/null 2>&1; then
  exec perl -e '
    use Fcntl qw(LOCK_EX);
    my $path = shift;
    open my $lock, ">>", $path or die "Could not open the Fresh project lock: $!\\n";
    local $SIG{ALRM} = sub { die "Could not lock this Fresh project for launch.\\n"; };
    alarm 12;
    flock $lock, LOCK_EX or die "Could not lock this Fresh project: $!\\n";
    alarm 0;
    my $status = system @ARGV;
    exit($status == -1 || ($status & 127) ? 1 : $status >> 8);
  ' "$state/launch.lock" sh -c "$4" sh "$1" "$3" "$state" "$key" "$5" "$6" "$7"
fi
printf '%s\\n' 'Fresh launch needs flock or Perl to lock this project on the SSH host.' >&2
exit 1
`;

const start = `
set -eu
state=$3
key=$4
started() { LC_ALL=C ps -o lstart= -p "$1"; }
running() {
  process_state=$(LC_ALL=C ps -o stat= -p "$1") || return 1
  case "$process_state" in *Z*|*X*|'') return 1;; esac
}
stop_requested() {
  if [ "$pid" != "$6" ] || [ "$stamp" != "$7" ]; then exit 45; fi
  python3 - "$pid" "$stamp" "herdr-$key" <<'PY'
import os, signal, subprocess, sys

pid, expected_start, expected_name = sys.argv[1:]
pid = int(pid)
if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
    sys.exit('This SSH host cannot signal an identity-bound Fresh process.')
try:
    handle = os.pidfd_open(pid)
except ProcessLookupError:
    sys.exit(0)
try:
    started = subprocess.run(['ps', '-o', 'lstart=', '-p', str(pid)],
                             env=dict(os.environ, LC_ALL='C'), capture_output=True, text=True)
    if started.returncode or started.stdout.rstrip('\\n') != expected_start:
        sys.exit(45)
    with open(f'/proc/{pid}/cmdline', 'rb') as stream:
        args = stream.read().split(b'\\0')
    if not any(left == b'--session-name' and right == expected_name.encode()
               for left, right in zip(args, args[1:])):
        sys.exit(45)
    signal.pidfd_send_signal(handle, signal.SIGTERM)
except (FileNotFoundError, ProcessLookupError):
    sys.exit(0)
finally:
    os.close(handle)
PY
  tries=0
  while running "$pid" && [ "$(started "$pid")" = "$stamp" ]; do
    tries=$((tries + 1))
    if [ "$tries" -ge 10 ]; then
      printf '%s\\n' 'Fresh did not exit after the termination request.' >&2
      exit 1
    fi
    sleep 1
  done
  exit 0
}
if [ -r "$state/session" ]; then
  {
    read -r pid
    read -r port
    IFS= read -r stamp
  } < "$state/session"
  case "$pid:$port" in
    *[!0-9:]*|:*|*:) ;;
    *)
      if [ -n "$stamp" ] && running "$pid" && [ "$(started "$pid")" = "$stamp" ]; then
        if [ "$5" = stop ]; then stop_requested "$@"; fi
        printf '%s\\n' "$port" "$pid" "$stamp"
        exit 0
      fi
      ;;
  esac
  if [ "$5" != replace ]; then
    printf '%s\\n' "$port" "$pid" "$stamp"
    exit 44
  fi
fi
case "$5" in inspect|stop) exit 44;; esac
port=$2
nohup "$1" --web "127.0.0.1:$port" --session-name "herdr-$key" \
  9>&- </dev/null >"$state/fresh.log" 2>&1 &
pid=$!
tries=0
while kill -0 "$pid" 2>/dev/null; do
  if grep -Fqx "fresh web on http://127.0.0.1:$port" "$state/fresh.log"; then
    stamp=$(started "$pid")
    printf '%s\\n' "$pid" "$port" "$stamp" > "$state/session.tmp"
    mv -f "$state/session.tmp" "$state/session"
    printf '%s\\n' "$port" "$pid" "$stamp"
    exit 0
  fi
  tries=$((tries + 1))
  if [ "$tries" -ge 12 ]; then
    kill "$pid" 2>/dev/null || :
    break
  fi
  sleep 1
done
tail -n 12 "$state/fresh.log" >&2
exit 1
`;

export class FreshSessionEnded extends Error {
  constructor(machine, identity = null) {
    super(`The Fresh session on ${machine} has ended. Unsaved edits from that session are unavailable.`);
    this.identity = identity;
  }
}

async function remoteFresh(exec, { destination, options }, { machine, host, root }, executable, mode, expected = []) {
  const candidatePort = 49152 + Math.floor(Math.random() * 16384);
  const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
  const [expectedPid = "", expectedStarted = ""] = expected;
  const launch = ["sh", "-c", withProjectLock, "sh", executable, host, String(candidatePort), start, mode, expectedPid, expectedStarted].map(quote).join(" ");
  const command = `cd -- ${quote(root)} && ${launch}`;
  const result = await exec("ssh.exe", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", ...options, "--", destination, command], { timeout: mode === "stop" ? 50000 : 30000 });
  const [portText, pid, started] = result.stdout.trim().split(/\r?\n/);
  const identity = pid && started ? JSON.stringify([pid, started]) : null;
  if (result.code === 44) throw new FreshSessionEnded(machine, identity);
  if (result.code === 45) throw new Error(`The Fresh session on ${machine} changed. Open the termination command again to inspect it.`);
  if (result.code !== 0) {
    const action = mode === "stop" ? "end the Fresh session" : mode === "inspect" ? "inspect the Fresh session" : "start Fresh";
    throw new Error(`Could not ${action} on ${machine}: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  if (mode === "stop") return;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !identity) {
    throw new Error(`Fresh on ${machine} did not report a valid port.`);
  }
  return { port, identity };
}

export function startFresh(exec, endpoint, project, executable, allowReplacement = false) {
  return remoteFresh(exec, endpoint, project, executable, allowReplacement ? "replace" : "preserve");
}

export function probeFreshSession(exec, endpoint, project) {
  return remoteFresh(exec, endpoint, project, "", "inspect");
}

export function stopFreshSession(exec, endpoint, project, identity) {
  return remoteFresh(exec, endpoint, project, "", "stop", JSON.parse(identity));
}
